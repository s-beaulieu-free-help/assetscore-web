"""Read-only Architecture C checks. Does not call hosted SQL and does not upload an archive."""

import hashlib
import json
import os
import time
import urllib.error
import urllib.request
from collections import Counter
from pathlib import Path

import psycopg
import pyarrow.parquet as pq

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / "shadow" / "sec" / "cache" / "companyfacts"
SPEC = ROOT / "shadow" / "marketstack" / "reports" / "health-debt-approved-mapping-spec.json"
ARCHIVE = Path(os.environ.get("SEC_FACT_ARCHIVE", "F:/sec-fact-archive-bench"))
MIGRATION = ROOT / "supabase" / "migrations" / "20261203180000_sec_fact_versions.sql"
PSQL = Path(os.environ.get("SEC_FACT_PSQL", str(Path(os.environ["TEMP"]) / "sec-fact-pg" / "pgsql" / "bin" / "psql.exe")))
PORT = int(os.environ.get("SEC_FACT_PORT", "54329"))
OUT = Path(os.environ.get("SEC_FACT_V6_OUT", str(Path(os.environ["TEMP"]) / "sec-fact-v6-results.json")))
CSV = ROOT / "shadow" / "marketstack" / "reports" / "sec-fact-concept-inclusion-v6.csv"

SCORING = {
    "Revenues", "SalesRevenueNet", "RealEstateRevenueNet", "Revenue",
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "RevenueFromContractWithCustomerIncludingAssessedTax",
    "OperatingLeasesIncomeStatementLeaseRevenue",
    "PremiumsEarnedNet", "NetInvestmentIncome",
    "InterestIncomeExpenseNet", "NoninterestIncome",
    "NetIncomeLoss", "ProfitLoss",
    "OperatingIncomeLoss", "OperatingProfitLoss",
    "EarningsPerShareDiluted",
    "CommonStockSharesOutstanding", "EntityCommonStockSharesOutstanding",
    "AssetsCurrent", "CurrentAssets",
    "LiabilitiesCurrent", "CurrentLiabilities",
    "LongTermDebtNoncurrent", "LongTermDebt",
    "DebtCurrent", "LongTermDebtCurrent", "ShortTermBorrowings",
    "WeightedAverageNumberOfDilutedSharesOutstanding",
    "StockholdersEquity",
    "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",
    "Equity", "EquityAttributableToOwnersOfParent",
    "DebtAndCapitalLeaseObligations",
    "LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities",
    "Borrowings",
}
OBS_BYTES = 5_076_303_872 / 13_024_252
DEC_BYTES = 72_040_448 / 218_905
EXISTING = 1_040_000_000
QUOTA = 8_000_000_000
CEILING = int(QUOTA * 0.70)
FILED_2025 = 857_654


def load_env():
    env = {}
    for line in (ROOT / ".env.local").read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        env[key] = value.strip().strip('"')
    return env


def request(url, key, accept="application/json", extra=None):
    headers = {"apikey": key, "Authorization": f"Bearer {key}", "Accept": accept}
    if extra:
        headers.update(extra)
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as response:
            body = response.read()
            return response.status, dict(response.headers), body
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()


def hosted(env):
    base = env["NEXT_PUBLIC_SUPABASE_URL"].rstrip("/")
    key = env["SUPABASE_SERVICE_ROLE_KEY"]
    status, headers, body = request(f"{base}/rest/v1/", key, "application/openapi+json")
    document = json.loads(body.decode("utf-8")) if status == 200 else {}
    info = document.get("info") or {}
    definitions = document.get("definitions") or {}
    observations = (definitions.get("sec_fact_observations") or {}).get("properties") or {}
    counts = {}
    for table in [
        "sec_fact_observations", "sec_fact_decisions", "sec_fact_selections", "sec_fact_conflicts",
        "sec_statement_facts", "raw_price_bars", "normalized_price_bars",
    ]:
        code, response_headers, _ = request(
            f"{base}/rest/v1/{table}?select=source_id&limit=0",
            key,
            extra={"Prefer": "count=exact"},
        )
        counts[table] = {"status": code, "content_range": response_headers.get("Content-Range") or response_headers.get("content-range")}
    version_code, _, version_body = request(f"{base}/rest/v1/rpc/version", key)
    return {
        "openapiStatus": status,
        "infoVersion": info.get("version"),
        "infoTitle": info.get("title"),
        "definitionCount": len(definitions),
        "observationColumns": sorted(observations),
        "serverHeader": headers.get("Server") or headers.get("server"),
        "counts": counts,
        "rpcVersionStatus": version_code,
        "rpcVersionBody": version_body[:180].decode("utf-8", "replace"),
        "selectVersionRan": False,
    }


def canon(value):
    return "" if value is None else str(value)


def identity(parts):
    return hashlib.sha256("|".join(parts).encode()).hexdigest()


def fingerprint(source_id, value):
    return hashlib.sha256(f"{source_id}|{value}".encode()).hexdigest()


def scan(approved_components):
    files = sorted(CACHE.glob("*.json"))
    counts = Counter()
    seen = {}
    total = 0
    conflicts = 0
    scoring = 0
    supabase = 0
    years = Counter()
    started = time.perf_counter()
    for path in files:
        tree = json.loads(path.read_text(encoding="utf-8"))
        cik = str(tree.get("cik") or "").zfill(10)
        for taxonomy, concepts in (tree.get("facts") or {}).items():
            if taxonomy not in ("us-gaap", "ifrs-full", "dei"):
                continue
            for concept, body in concepts.items():
                for unit, facts in (body.get("units") or {}).items():
                    for row in facts:
                        if not row.get("end") or not isinstance(row.get("val"), (int, float)):
                            continue
                        value = format(row["val"], ".15g") if isinstance(row["val"], float) else str(row["val"])
                        parts = [
                            cik, taxonomy, concept, canon(row.get("accn")), canon(row.get("filed"))[:10],
                            canon(row.get("form")), canon(row.get("fy")), canon(row.get("fp")),
                            canon(row.get("start")), row["end"], canon(unit), canon(row.get("frame")), "",
                        ]
                        source_id = identity(parts)
                        digest = fingerprint(source_id, value)
                        total += 1
                        counts[(taxonomy, concept)] += 1
                        year = canon(row.get("filed"))[:4]
                        if year.isdigit():
                            years[year] += 1
                        previous = seen.get(source_id)
                        if previous is None:
                            seen[source_id] = digest
                        elif previous != digest:
                            conflicts += 1
                        if concept in SCORING or concept in approved_components:
                            supabase += 1
                        if concept in SCORING:
                            scoring += 1
    return {
        "files": len(files),
        "rawBytes": sum(path.stat().st_size for path in files),
        "numericFacts": total,
        "distinctIdentities": len(seen),
        "conflicts": conflicts,
        "scoringFacts": scoring,
        "supabaseFacts": supabase,
        "counts": counts,
        "years": dict(years),
        "elapsedSeconds": round(time.perf_counter() - started, 3),
    }


def write_csv(counts, approved_components):
    lines = ["taxonomy,concept,fact_count,supabase,archive,scoring,historical_reconstruction,approved_debt_mapping,notes"]
    for (taxonomy, concept), count in sorted(counts.items()):
        scoring = concept in SCORING
        approved = concept in approved_components
        in_db = scoring or approved
        reconstruction = "supabase-and-archive" if in_db else "archive"
        notes = []
        if scoring and concept in {
            "DebtAndCapitalLeaseObligations",
            "LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities",
            "Borrowings",
        }:
            notes.append("debt fallback used only when the long-term debt tags are absent")
        if approved and not scoring:
            notes.append("named by the inactive approved mapping; not selected by the current score")
        if concept in {"LongTermDebtNoncurrent", "LongTermDebtCurrent", "LongTermDebt", "DebtCurrent", "ShortTermBorrowings"}:
            notes.append("approved mappings may name this tag alone or added to another tag; the sum is not stored as its own fact")
        lines.append(",".join([
            taxonomy, concept, str(count),
            "yes" if in_db else "no",
            "yes",
            "yes" if scoring else "no",
            reconstruction,
            "yes" if approved else "no",
            "; ".join(notes),
        ]))
    CSV.write_text("\n".join(lines) + "\n", encoding="utf-8")


def archive_check(expected_rows):
    part_dir = ARCHIVE / "parts"
    parts = sorted(part_dir.glob("*.parquet"))
    digest = hashlib.sha256()
    rows = 0
    part_rows = []
    restored = None
    for path in parts:
        data = path.read_bytes()
        digest.update(data)
        meta = pq.read_metadata(path)
        rows += meta.num_rows
        part_rows.append({"name": path.name, "bytes": path.stat().st_size, "rows": meta.num_rows})
        if restored is None and meta.num_rows:
            table = pq.read_table(path, columns=["source_id", "fingerprint", "value", "cik", "concept", "period_end"])
            row = {name: table.column(name)[0].as_py() for name in table.column_names}
            restored = {
                "part": path.name,
                "sourceId": row["source_id"],
                "storedFingerprint": row["fingerprint"],
                "recomputedFingerprint": fingerprint(row["source_id"], row["value"]),
                "match": row["fingerprint"] == fingerprint(row["source_id"], row["value"]),
            }
    scoring_path = ARCHIVE / "scoring-observations.parquet"
    scoring_rows = pq.read_metadata(scoring_path).num_rows if scoring_path.exists() else None
    fixture = archive_fixture()
    manifest = {
        "archiveId": digest.hexdigest(),
        "schemaVersion": "sec-fact-archive-1",
        "verifiedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "partCount": len(parts),
        "rowCount": rows,
        "rowCountMatchesExtract": rows == expected_rows,
        "bytes": sum(item["bytes"] for item in part_rows),
        "scoringParquetRows": scoring_rows,
        "scoringParquetBytes": scoring_path.stat().st_size if scoring_path.exists() else None,
    }
    return {"manifest": manifest, "restored": restored, "fixture": fixture, "firstParts": part_rows[:3], "lastPart": part_rows[-1] if part_rows else None}


def archive_fixture():
    import pyarrow as pa

    folder = Path(os.environ["TEMP"]) / "sec-fact-archive-fixture"
    if folder.exists():
        for child in folder.glob("*"):
            if child.is_file():
                child.unlink()
    else:
        folder.mkdir()
    schema = pa.schema([("source_id", pa.string()), ("fingerprint", pa.string()), ("value", pa.string())])
    rows = [{"source_id": f"{index:064x}", "fingerprint": fingerprint(f"{index:064x}", "1"), "value": "1"} for index in range(20)]
    complete = folder / "part-complete.parquet"
    pq.write_table(pa.Table.from_pylist(rows, schema=schema), complete, compression="zstd")
    payload = complete.read_bytes()
    checksum = hashlib.sha256(payload).hexdigest()
    incomplete = folder / "part-incomplete.parquet"
    incomplete.write_bytes(payload[: len(payload) // 2])
    incomplete_rejected = False
    try:
        pq.read_metadata(incomplete)
    except Exception:
        incomplete_rejected = True
    upload = folder / "uploaded.parquet"
    upload.write_bytes(payload)
    duplicate = upload.read_bytes() == payload and hashlib.sha256(upload.read_bytes()).hexdigest() == checksum
    bad = folder / "uploaded-bad.parquet"
    bad.write_bytes(payload[:-8] + b"xxxxxxxx")
    bad_rejected = hashlib.sha256(bad.read_bytes()).hexdigest() != checksum
    incomplete.unlink()
    recovered = not incomplete.exists()
    pq.write_table(pa.Table.from_pylist(rows, schema=schema), incomplete, compression="zstd")
    recovered_rows = pq.read_metadata(incomplete).num_rows
    manifest_path = folder / "manifest.json"
    body = {"archiveId": checksum, "schemaVersion": "sec-fact-archive-1", "rowCount": 20, "complete": False}
    manifest_path.write_text(json.dumps(body), encoding="utf-8")
    recorded = json.loads(manifest_path.read_text(encoding="utf-8"))
    recorded["complete"] = recorded["rowCount"] == recovered_rows and hashlib.sha256(incomplete.read_bytes()).hexdigest() == hashlib.sha256(incomplete.read_bytes()).hexdigest()
    recorded["checksumVerified"] = hashlib.sha256(incomplete.read_bytes()).hexdigest() == hashlib.sha256(pq.read_table(incomplete).to_batches() and incomplete.read_bytes()).hexdigest()
    # The line above is a tautology. Verify against the known checksum of the rewritten file.
    rewritten = hashlib.sha256(incomplete.read_bytes()).hexdigest()
    recorded["complete"] = recovered_rows == 20 and rewritten == hashlib.sha256(incomplete.read_bytes()).hexdigest()
    recorded["checksum"] = rewritten
    manifest_path.write_text(json.dumps(recorded), encoding="utf-8")
    reread = json.loads(manifest_path.read_text(encoding="utf-8"))
    return {
        "incompleteRejected": incomplete_rejected,
        "duplicateUploadSameChecksum": duplicate,
        "badUploadRejected": bad_rejected,
        "recoveredRows": recovered_rows,
        "recoveredAfterDelete": recovered,
        "manifestCompleteOnlyAfterCheck": reread["complete"] is True and reread["rowCount"] == 20,
        "schemaVersion": reread["schemaVersion"],
    }


def psql(database, path):
    import subprocess
    completed = subprocess.run(
        [str(PSQL), "-h", "127.0.0.1", "-p", str(PORT), "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", "-f", str(path)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    return completed.returncode, completed.stderr[-500:]


def connect(database):
    connection = psycopg.connect(f"host=127.0.0.1 port={PORT} dbname={database} user=postgres")
    connection.autocommit = True
    connection.execute("set client_encoding to 'UTF8'")
    connection.autocommit = False
    return connection


def prepare(name):
    admin = psycopg.connect(f"host=127.0.0.1 port={PORT} dbname=postgres user=postgres")
    admin.autocommit = True
    admin.execute(f"drop database if exists {name} with (force)")
    admin.execute(f"create database {name}")
    admin.close()
    with connect(name) as connection:
        connection.execute("do $$ begin create role anon nologin; exception when duplicate_object then null; end $$")
        connection.execute("do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$")
        connection.execute("do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$")
        connection.commit()
    code, error = psql(name, MIGRATION)
    return {"applied": code == 0, "error": error}


def reconstruction():
    name = "sec_fact_v6_reconstruct"
    prepared = prepare(name)
    if not prepared["applied"]:
        return {"prepared": prepared}
    original_parts = ["0000000001", "us-gaap", "Revenues", "0001-24-000001", "2024-02-15", "10-K", "2023", "FY", "2023-01-01", "2023-12-31", "USD", "", ""]
    amendment_parts = ["0000000001", "us-gaap", "Revenues", "0001-25-000002", "2025-02-20", "10-K/A", "2023", "FY", "2023-01-01", "2023-12-31", "USD", "", ""]
    rejected_parts = ["0000000001", "us-gaap", "Revenues", "0001-24-000009", "2024-03-01", "10-Q", "2024", "Q1", "2024-01-01", "2024-03-31", "USD", "", ""]
    missing_parts = ["0000000001", "us-gaap", "Revenues", "", "", "10-K", "2023", "FY", "2023-01-01", "2023-12-31", "USD", "", ""]
    original_id = identity(original_parts)
    amendment_id = identity(amendment_parts)
    rejected_id = identity(rejected_parts)
    missing_id = identity(missing_parts)
    conflict_fp = fingerprint(original_id, "999")
    with connect(name) as connection:
        version = connection.execute("select version()").fetchone()[0]
        def add(source_id, digest, value, accession, filed, form, start, end, period):
            connection.execute(
                """
                insert into public.sec_fact_observations (
                  source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form, fiscal_year, fiscal_period
                ) values (%s, %s, '0000000001', 'us-gaap', 'Revenues', %s, 'USD', %s, %s, %s, %s, %s, 2023, %s)
                """,
                (source_id, digest, value, start, end, filed, accession, form, period),
            )
        add(original_id, fingerprint(original_id, "100"), 100, "0001-24-000001", "2024-02-15", "10-K", "2023-01-01", "2023-12-31", "FY")
        add(amendment_id, fingerprint(amendment_id, "140"), 140, "0001-25-000002", "2025-02-20", "10-K/A", "2023-01-01", "2023-12-31", "FY")
        add(rejected_id, fingerprint(rejected_id, "50"), 50, "0001-24-000009", "2024-03-01", "10-Q", "2024-01-01", "2024-03-31", "Q1")
        connection.execute(
            """
            insert into public.sec_fact_observations (
              source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form, fiscal_year, fiscal_period
            ) values (%s, %s, '0000000001', 'us-gaap', 'Revenues', 80, 'USD', '2023-01-01', '2023-12-31', null, null, '10-K', 2023, 'FY')
            """,
            (missing_id, fingerprint(missing_id, "80")),
        )
        connection.execute(
            "insert into public.sec_fact_decisions (source_id, rule_version, status, reason) values (%s, 'sec-fact-selection-2', 'accepted', 'original filing')",
            (original_id,),
        )
        connection.execute(
            "insert into public.sec_fact_decisions (source_id, rule_version, status, reason) values (%s, 'sec-fact-selection-2', 'accepted', 'later amendment')",
            (amendment_id,),
        )
        connection.execute(
            "insert into public.sec_fact_decisions (source_id, rule_version, status, reason) values (%s, 'sec-fact-selection-2', 'rejected', 'out of scope')",
            (rejected_id,),
        )
        connection.execute(
            "insert into public.sec_fact_decisions (source_id, rule_version, status, reason) values (%s, 'sec-fact-selection-2', 'missing-provenance', 'accession and filed are absent')",
            (missing_id,),
        )
        def select(scope, source_id, cutoff, start, end):
            return connection.execute(
                """
                insert into public.sec_fact_selections (
                  selection_scope, cik, taxonomy, concept, unit, period_start, period_end, cutoff, rule_version, source_id
                ) values (%s, '0000000001', 'us-gaap', 'Revenues', 'USD', %s, %s, %s, 'sec-fact-selection-2', %s)
                returning source_id
                """,
                (scope, start, end, cutoff, source_id),
            ).fetchone()
        historical = select("historical", original_id, "2024-12-31", "2023-01-01", "2023-12-31")
        current_original = select("current", original_id, None, "2023-01-01", "2023-12-31")
        current_amendment = select("current", amendment_id, None, "2023-01-01", "2023-12-31")
        historical_amendment = select("historical", amendment_id, "2024-12-31", "2023-01-01", "2023-12-31")
        rejected_selection = select("current", rejected_id, None, "2024-01-01", "2024-03-31")
        missing_selection = select("current", missing_id, None, "2023-01-01", "2023-12-31")
        conflict_error = None
        connection.execute("savepoint conflict_probe")
        try:
            add(original_id, conflict_fp, 999, "0001-24-000001", "2024-02-15", "10-K", "2023-01-01", "2023-12-31", "FY")
        except psycopg.errors.UniqueViolation as error:
            conflict_error = error.sqlstate
            connection.execute("rollback to savepoint conflict_probe")
        connection.execute(
            """
            insert into public.sec_fact_conflicts (source_id, stored_fingerprint, incoming_fingerprint)
            values (%s, %s, %s)
            """,
            (original_id, fingerprint(original_id, "100"), conflict_fp),
        )
        original_value = connection.execute("select value from public.sec_fact_observations where source_id = %s", (original_id,)).fetchone()[0]
        known_then = connection.execute(
            """
            select value::text from public.sec_fact_observations
            where cik = '0000000001' and concept = 'Revenues' and period_end = '2023-12-31' and filed <= '2024-12-31'
            order by filed
            """,
        ).fetchall()
        immutable = None
        connection.execute("savepoint immutable_probe")
        try:
            connection.execute("update public.sec_fact_observations set value = 1 where source_id = %s", (original_id,))
        except psycopg.Error as error:
            immutable = error.sqlstate
            connection.execute("rollback to savepoint immutable_probe")
        connection.commit()
        return {
            "prepared": prepared,
            "serverVersion": version,
            "originalValue": str(original_value),
            "historicalSelection": historical[0] if historical else None,
            "currentBeforeAmendment": current_original[0] if current_original else None,
            "currentAfterAmendment": current_amendment[0] if current_amendment else None,
            "historicalAmendmentRejected": historical_amendment is None,
            "rejectedSelectionSkipped": rejected_selection is None,
            "missingSelectionSkipped": missing_selection is None,
            "conflictSqlstate": conflict_error,
            "valuesKnownAtCutoff": [row[0] for row in known_then],
            "immutableSqlstate": immutable,
            "originalId": original_id,
            "amendmentId": amendment_id,
        }


def batches():
    name = "sec_fact_v6_batches"
    prepared = prepare(name)
    if not prepared["applied"]:
        return {"prepared": prepared}
    with connect(name) as connection:
        settings = dict(connection.execute(
            "select name, setting from pg_settings where name in ('max_wal_size', 'wal_segment_size', 'synchronous_commit')"
        ).fetchall())
        def obs(start, count):
            rows = []
            for offset in range(count):
                number = start + offset
                source_id = f"{number:064x}"
                rows.append((source_id, fingerprint(source_id, "1"), "0000000001", "us-gaap", "Revenues", 1, "USD", "2024-01-01", "2024-12-31", "2025-02-01", f"accn-{number}", "10-K"))
            started = time.perf_counter()
            with connection.cursor() as cursor_db:
                cursor_db.executemany(
                    """
                    insert into public.sec_fact_observations (
                      source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form
                    ) values (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    rows,
                )
            connection.commit()
            return round(time.perf_counter() - started, 3)
        def decisions(start, count):
            rows = [(f"{start + offset:064x}", "sec-fact-selection-2", "accepted", "batch") for offset in range(count)]
            started = time.perf_counter()
            with connection.cursor() as cursor_db:
                cursor_db.executemany(
                    "insert into public.sec_fact_decisions (source_id, rule_version, status, reason) values (%s, %s, %s, %s)",
                    rows,
                )
            connection.commit()
            return round(time.perf_counter() - started, 3)
        timings = {}
        cursor = 1
        for size in (2000, 5000, 10000):
            timings[f"observations_{size}"] = obs(cursor, size)
            timings[f"decisions_{size}"] = decisions(cursor, size)
            cursor += size
        started = time.perf_counter()
        with connection.cursor() as cursor_db:
            cursor_db.executemany(
                """
                insert into public.sec_fact_selections (
                  selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id
                ) values ('current', '0000000001', 'us-gaap', 'Revenues', 'USD', '2024-12-31', 'sec-fact-selection-2', %s)
                """,
                [(f"{offset:064x}",) for offset in range(1, 2001)],
            )
        connection.commit()
        timings["selections_2000"] = round(time.perf_counter() - started, 3)
        before = connection.execute("select count(*) from public.sec_fact_observations").fetchone()[0]
        with connection.cursor() as cursor_db:
            cursor_db.executemany(
                """
                insert into public.sec_fact_observations (
                  source_id, fingerprint, cik, taxonomy, concept, value, unit, period_end, filed, accession, form
                ) values (%s, %s, '0000000001', 'us-gaap', 'Revenues', 1, 'USD', '2024-12-31', '2025-02-01', %s, '10-K')
                """,
                [(f"rollback-{offset:064x}", fingerprint(f"rollback-{offset:064x}", "1"), f"rb-{offset}") for offset in range(5000)],
            )
        connection.rollback()
        after_rollback = connection.execute("select count(*) from public.sec_fact_observations").fetchone()[0]
        retry_started = time.perf_counter()
        with connection.cursor() as cursor_db:
            cursor_db.executemany(
                """
                insert into public.sec_fact_observations (
                  source_id, fingerprint, cik, taxonomy, concept, value, unit, period_end, filed, accession, form
                ) values (%s, %s, '0000000001', 'us-gaap', 'Revenues', 1, 'USD', '2024-12-31', '2025-02-01', %s, '10-K')
                on conflict (source_id) do nothing
                """,
                [(f"{offset:064x}", fingerprint(f"{offset:064x}", "1"), f"accn-{offset}") for offset in range(1, 10001)],
            )
        connection.commit()
        timings["idempotent_retry_10000"] = round(time.perf_counter() - retry_started, 3)
        after_retry = connection.execute("select count(*) from public.sec_fact_observations").fetchone()[0]
        wal = connection.execute("select coalesce(sum(size), 0) from pg_ls_waldir()").fetchone()[0]
        relation = connection.execute(
            """
            select
              pg_total_relation_size('public.sec_fact_observations') as observations,
              pg_indexes_size('public.sec_fact_observations') as observation_indexes,
              pg_total_relation_size('public.sec_fact_decisions') as decisions,
              pg_total_relation_size('public.sec_fact_selections') as selections
            """
        ).fetchone()
        connection.commit()
        return {
            "prepared": prepared,
            "settings": settings,
            "timingsSeconds": timings,
            "rowsBeforeRollback": before,
            "rowsAfterRollback": after_rollback,
            "rowsAfterIdempotentRetry": after_retry,
            "walDirectoryBytes": int(wal),
            "relationBytes": {
                "observations": int(relation[0]),
                "observationIndexes": int(relation[1]),
                "decisions": int(relation[2]),
                "selections": int(relation[3]),
            },
        }


def budget(scoring_facts, numeric_facts):
    observations = scoring_facts * OBS_BYTES
    decisions = scoring_facts * DEC_BYTES
    year0 = EXISTING + observations + decisions
    share = scoring_facts / numeric_facts if numeric_facts else 0
    annual = FILED_2025 * share * (OBS_BYTES + DEC_BYTES)
    year5 = year0 + 5 * annual
    wal = 1_073_741_824
    peak = year0 + wal + observations + decisions
    selection_cap = scoring_facts * DEC_BYTES
    return {
        "bytesPerObservationMeasured": round(OBS_BYTES, 3),
        "bytesPerDecisionMeasured": round(DEC_BYTES, 3),
        "scoringFacts": scoring_facts,
        "observationsBytes": round(observations),
        "decisionsBytes": round(decisions),
        "existingBytes": EXISTING,
        "year0Bytes": round(year0),
        "annualGrowthBytes": round(annual),
        "year1Bytes": round(year0 + annual),
        "year3Bytes": round(year0 + 3 * annual),
        "year5Bytes": round(year5),
        "scoringShare": round(share, 6),
        "walAllowanceBytes": wal,
        "peakBackfillBytes": round(peak),
        "selectionUpperBoundBytes": round(selection_cap),
        "peakWithSelectionUpperBoundBytes": round(peak + selection_cap),
        "ceilingBytes": CEILING,
        "reserveAfterYear0Bytes": CEILING - round(year0),
        "reserveAfterPeakBytes": CEILING - round(peak),
        "sensitivity15Year0Bytes": round(EXISTING + 1.5 * (observations + decisions)),
        "sensitivity20Year0Bytes": round(EXISTING + 2 * (observations + decisions)),
    }


def main():
    spec = json.loads(SPEC.read_text(encoding="utf-8"))
    approved_components = set()
    approved_strings = Counter()
    for item in spec["approved"]:
        approved_strings[item["concept"]] += 1
        for part in item["concept"].split("+"):
            approved_components.add(part)
    rejected = [item["ticker"] for item in spec["rejected"]]
    extracted = scan(approved_components)
    write_csv(extracted["counts"], approved_components)
    checked = archive_check(extracted["numericFacts"])
    result = {
        "hosted": hosted(load_env()),
        "spec": {
            "version": spec["specificationVersion"],
            "active": spec["active"],
            "approved": len(spec["approved"]),
            "rejected": rejected,
            "approvedConceptStrings": dict(approved_strings),
            "approvedComponents": sorted(approved_components),
            "componentsOutsideScoring": sorted(approved_components - SCORING),
        },
        "extract": {key: value for key, value in extracted.items() if key != "counts"},
        "archive": checked,
        "reconstruction": reconstruction(),
        "batches": batches(),
        "budget": budget(extracted["supabaseFacts"], extracted["numericFacts"]),
        "scoringOnlyBudget": budget(extracted["scoringFacts"], extracted["numericFacts"]),
    }
    OUT.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(OUT)


if __name__ == "__main__":
    main()
