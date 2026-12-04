import hashlib
import json
import os
import time
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

CACHE = Path("shadow/sec/cache/companyfacts")
OUT = Path(os.environ.get("SEC_FACT_ARCHIVE", "F:/sec-fact-archive-bench"))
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
}
SCHEMA = pa.schema([
    ("cik", pa.string()),
    ("taxonomy", pa.string()),
    ("concept", pa.string()),
    ("unit", pa.string()),
    ("value", pa.string()),
    ("period_start", pa.string()),
    ("period_end", pa.string()),
    ("filed", pa.string()),
    ("accession", pa.string()),
    ("form", pa.string()),
    ("fiscal_year", pa.string()),
    ("fiscal_period", pa.string()),
    ("frame", pa.string()),
    ("source_id", pa.string()),
    ("fingerprint", pa.string()),
])


def canon(value):
    return "" if value is None else str(value)


def identity(parts):
    return hashlib.sha256("|".join(parts).encode()).hexdigest()


def fingerprint(source_id, value):
    return hashlib.sha256(f"{source_id}|{value}".encode()).hexdigest()


def rows_from_tree(tree):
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
                    yield {
                        "cik": cik,
                        "taxonomy": taxonomy,
                        "concept": concept,
                        "unit": unit,
                        "value": value,
                        "period_start": canon(row.get("start")),
                        "period_end": row["end"],
                        "filed": canon(row.get("filed"))[:10],
                        "accession": canon(row.get("accn")),
                        "form": canon(row.get("form")),
                        "fiscal_year": canon(row.get("fy")),
                        "fiscal_period": canon(row.get("fp")),
                        "frame": canon(row.get("frame")),
                        "source_id": source_id,
                        "fingerprint": fingerprint(source_id, value),
                    }


def write_batch(path, rows, **options):
    table = pa.Table.from_pylist(rows, schema=SCHEMA)
    pq.write_table(table, path, compression=options.get("compression", "zstd"), row_group_size=100_000)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    files = sorted(CACHE.glob("*.json"))
    raw_bytes = sum(path.stat().st_size for path in files)
    part_dir = OUT / "parts"
    part_dir.mkdir(exist_ok=True)
    for old in part_dir.glob("*.parquet"):
        old.unlink()
    partial = OUT / "observations.partial.parquet"
    final = OUT / "observations.parquet"
    if final.exists():
        final.unlink()
    if partial.exists():
        partial.unlink()
    scoring_path = OUT / "scoring-observations.parquet"
    seen = {}
    filed_years = {}
    buffer = []
    scoring_buffer = []
    part_index = 0
    total = 0
    scoring = 0
    conflicts = 0
    sample = None
    started = time.perf_counter()
    interrupted_ok = False
    for index, path in enumerate(files):
        tree = json.loads(path.read_text(encoding="utf-8"))
        file_rows = []
        for row in rows_from_tree(tree):
            total += 1
            year = row["filed"][:4]
            if year.isdigit():
                filed_years[year] = filed_years.get(year, 0) + 1
            previous = seen.get(row["source_id"])
            if previous is None:
                seen[row["source_id"]] = row["fingerprint"]
            elif previous != row["fingerprint"]:
                conflicts += 1
            if sample is None:
                sample = {"file": path.name, **row}
            buffer.append(row)
            file_rows.append(row)
            if row["concept"] in SCORING:
                scoring += 1
                scoring_buffer.append(row)
            if len(buffer) >= 200_000:
                write_batch(part_dir / f"part-{part_index:04d}.parquet", buffer)
                part_index += 1
                buffer.clear()
        if index == 0 and file_rows:
            write_batch(partial, file_rows)
            partial.unlink()
            interrupted_ok = not partial.exists() and not final.exists()
    if buffer:
        write_batch(part_dir / f"part-{part_index:04d}.parquet", buffer)
    if scoring_buffer:
        write_batch(scoring_path, scoring_buffer)
    elapsed = time.perf_counter() - started
    part_bytes = sum(path.stat().st_size for path in part_dir.glob("*.parquet"))
    scoring_bytes = scoring_path.stat().st_size if scoring_path.exists() else 0
    digest = hashlib.sha256()
    for path in sorted(part_dir.glob("*.parquet")):
        digest.update(path.read_bytes())
    lookup_ms = None
    lookup_rows = None
    restored = False
    if sample:
        lookup_started = time.perf_counter()
        table = pq.read_table(
            part_dir / "part-0000.parquet",
            filters=[("cik", "=", sample["cik"]), ("concept", "=", sample["concept"]), ("period_end", "=", sample["period_end"])],
        )
        lookup_ms = round((time.perf_counter() - lookup_started) * 1000, 3)
        lookup_rows = table.num_rows
        restored = lookup_rows > 0 and sample["fingerprint"] in table.column("fingerprint").to_pylist()
    identity_table = pq.read_table(
        part_dir / "part-0000.parquet",
        columns=["source_id", "fingerprint", "cik", "taxonomy", "concept", "accession", "filed", "period_end"],
    )
    slim = OUT / "identity-sample.parquet"
    pq.write_table(identity_table, slim, compression="zstd")
    print(json.dumps({
        "files": len(files),
        "rawJsonBytes": raw_bytes,
        "observations": total,
        "distinctIdentities": len(seen),
        "conflictingFingerprints": conflicts,
        "scoringObservations": scoring,
        "parquetBytes": part_bytes,
        "scoringParquetBytes": scoring_bytes,
        "identitySampleRows": identity_table.num_rows,
        "identitySampleBytes": slim.stat().st_size,
        "elapsedSeconds": round(elapsed, 3),
        "lookupMs": lookup_ms,
        "lookupRows": lookup_rows,
        "restored": restored,
        "archiveSha256": digest.hexdigest(),
        "interruptedPartialRemoved": interrupted_ok,
        "filedYears": filed_years,
        "sampleFile": None if sample is None else sample["file"],
    }, indent=2))


if __name__ == "__main__":
    main()
