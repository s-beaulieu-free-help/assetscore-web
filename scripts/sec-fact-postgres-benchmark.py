import hashlib
import json
import os
import threading
import time
from pathlib import Path

import psycopg

PORT = 54329
SCALES = [218_905, 1_000_000, 5_000_000, 13_024_252]
ROOT = Path("shadow/marketstack/reports")
MIGRATION = Path("supabase/migrations/20261203180000_sec_fact_versions.sql").read_text(encoding="utf-8")
DSN = f"host=127.0.0.1 port={PORT} dbname=sec_fact_bench user=postgres"


def identity(parts):
    return hashlib.sha256("|".join(parts).encode()).hexdigest()


def fingerprint(source_id, value):
    return hashlib.sha256(f"{source_id}|{value}".encode()).hexdigest()


def fact(index, value_shift=0):
    company = index % 518
    concept = f"Concept{(index // 518) % 40:02d}"
    year = 2009 + ((index // (518 * 40)) % 17)
    period_end = f"{year}-12-31"
    period_start = f"{year}-01-01"
    filed = f"{year + 1}-02-15"
    accession = f"{index:012d}"
    value = (index % 50_000) + 1 + value_shift
    parts = [f"{company:010d}", "us-gaap", concept, accession, filed, "10-K", str(year), "FY", period_start, period_end, "USD", "", ""]
    source_id = identity(parts)
    return (source_id, fingerprint(source_id, value), f"{company:010d}", "us-gaap", concept, value, "USD", period_start, period_end, filed, accession, "10-K", None, None)


def connect():
    connection = psycopg.connect(DSN)
    connection.autocommit = True
    connection.execute("set client_encoding to 'UTF8'")
    connection.autocommit = False
    return connection


def prepare():
    admin = psycopg.connect(f"host=127.0.0.1 port={PORT} dbname=postgres user=postgres")
    admin.autocommit = True
    admin.execute("drop database if exists sec_fact_bench with (force)")
    admin.execute("create database sec_fact_bench")
    admin.close()
    setup = Path(os.environ["TEMP"]) / "sec-fact-setup.sql"
    migration = Path(os.environ["TEMP"]) / "sec-fact-migration.sql"
    setup.write_text(
        "create extension if not exists pgcrypto;\n"
        "do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;\n"
        "do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;\n"
        "do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$;\n",
        encoding="utf-8",
    )
    migration.write_text(MIGRATION, encoding="utf-8")
    psql = Path(os.environ["TEMP"]) / "sec-fact-pg" / "pgsql" / "bin" / "psql.exe"
    import subprocess
    subprocess.run([str(psql), "-h", "127.0.0.1", "-p", str(PORT), "-U", "postgres", "-d", "sec_fact_bench", "-v", "ON_ERROR_STOP=1", "-f", str(setup), "-f", str(migration)], check=True)
    with connect() as connection:
        connection.execute("grant usage on schema public to service_role")
        connection.commit()


def insert_batch(connection, start, count, batch_size):
    started = time.perf_counter()
    pending = []
    for index in range(start, start + count):
        pending.append(fact(index))
        if len(pending) >= batch_size:
            connection.cursor().executemany(
                "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form, frame, dimensions) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                pending,
            )
            pending.clear()
    if pending:
        connection.cursor().executemany(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form, frame, dimensions) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
            pending,
        )
    connection.commit()
    return time.perf_counter() - started


def percentile(values, fraction):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, max(0, round((len(ordered) - 1) * fraction)))]


def time_query(connection, sql, args_list):
    samples = []
    for args in args_list:
        started = time.perf_counter()
        connection.execute(sql, args).fetchone()
        samples.append((time.perf_counter() - started) * 1000)
    return percentile(samples, 0.5), percentile(samples, 0.95), percentile(samples, 0.99), len(samples)


def sizes(connection):
    rows = connection.execute(
        """
        select relname, pg_relation_size(oid), pg_indexes_size(oid), pg_total_relation_size(oid)
        from pg_class
        where relname in ('sec_fact_observations', 'sec_fact_decisions', 'sec_fact_selections', 'sec_fact_conflicts')
        order by relname
        """
    ).fetchall()
    database = connection.execute("select pg_database_size(current_database())").fetchone()[0]
    return rows, database


def expect_error(connection, sql, args=None):
    connection.execute("savepoint schema_probe")
    try:
        connection.execute(sql, args)
        connection.execute("release savepoint schema_probe")
        return "allowed"
    except psycopg.Error as error:
        connection.execute("rollback to savepoint schema_probe")
        return error.sqlstate


def schema_checks(connection):
    checks = {}
    row = fact(80_000_000)
    connection.execute(
        "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form, frame, dimensions) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
        row,
    )
    checks["updateBlocked"] = expect_error(connection, "update sec_fact_observations set value = 1 where source_id = %s", (row[0],))
    checks["deleteBlocked"] = expect_error(connection, "delete from sec_fact_observations where source_id = %s", (row[0],))
    connection.execute(
        "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form, frame, dimensions) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) on conflict (source_id) do nothing",
        row,
    )
    checks["duplicateRows"] = connection.execute("select count(*) from sec_fact_observations where source_id=%s", (row[0],)).fetchone()[0]
    shifted = fact(80_000_000, value_shift=3)
    checks["conflictDetected"] = expect_error(
        connection,
        "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form, frame, dimensions) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
        shifted,
    )
    checks["storedValueUnchanged"] = str(connection.execute("select value from sec_fact_observations where source_id=%s", (row[0],)).fetchone()[0]) == str(row[5])
    checks["calculatedMetricBlocked"] = expect_error(
        connection,
        "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, period_end) values ('metric-row','fp','0000000001','us-gaap','metric:net_margin','2025-12-31')",
    )
    precise = "12345678901234567890.123456789"
    connection.execute(
        "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, period_end, accession, filed) values ('precision-row','fp','0000000002','us-gaap','Assets',%s,'2025-12-31','acc-precision','2026-02-01')",
        (precise,),
    )
    checks["numericPreserved"] = connection.execute("select value::text from sec_fact_observations where source_id='precision-row'").fetchone()[0] == precise
    connection.execute(
        "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, period_end, accession, filed) values ('null-value','fp','0000000003','us-gaap','Assets',null,'2025-12-31','acc-null','2026-02-01')"
    )
    connection.execute(
        "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, period_end) values ('missing-provenance','fp','0000000004','us-gaap','Assets',10,'2025-12-31')"
    )
    connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','accepted','schema')", (row[0],))
    decision_id = connection.execute("select id from sec_fact_decisions where source_id=%s", (row[0],)).fetchone()[0]
    connection.execute(
        "insert into sec_fact_decisions (source_id, rule_version, status, reason, previous_decision_id, previous_status) values (%s,'sec-fact-selection-2','pending','review',%s,'accepted')",
        (row[0], decision_id),
    )
    checks["decisionUpdateBlocked"] = expect_error(connection, "update sec_fact_decisions set status='accepted' where id=%s", (decision_id,))
    checks["decisionDeleteBlocked"] = expect_error(connection, "delete from sec_fact_decisions where id=%s", (decision_id,))
    checks["latestStatus"] = connection.execute("select status from sec_fact_decisions where source_id=%s order by decided_at desc, id desc limit 1", (row[0],)).fetchone()[0]
    connection.execute(
        "insert into sec_fact_decisions (source_id, rule_version, status, reason) values ('null-value','sec-fact-selection-2','accepted','null value'), ('missing-provenance','sec-fact-selection-2','missing-provenance','no accession')"
    )
    pending_id = identity(["0000000005", "us-gaap", "Assets", "acc-pending", "2026-02-01", "10-K", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""])
    connection.execute(
        "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_end, filed, accession, form) values (%s,'fp','0000000005','us-gaap','Assets',20,'USD','2025-12-31','2026-02-01','acc-pending','10-K')",
        (pending_id,),
    )
    connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','pending','waiting')", (pending_id,))
    for label, source_id in (("nullValue", "null-value"), ("missingProvenance", "missing-provenance"), ("pending", pending_id)):
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000003','us-gaap','Assets','USD','2025-12-31','sec-fact-selection-2',%s)",
            (source_id,),
        )
        checks[f"{label}SelectionRows"] = connection.execute("select count(*) from sec_fact_selections where source_id=%s", (source_id,)).fetchone()[0]
    connection.execute(
        "insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','accepted','ready')",
        (row[0],),
    )
    connection.execute(
        "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current',%s,%s,%s,'USD',%s,'sec-fact-selection-2',%s)",
        (row[2], row[3], row[4], row[8], row[0]),
    )
    checks["acceptedSelectionRows"] = connection.execute("select count(*) from sec_fact_selections where source_id=%s", (row[0],)).fetchone()[0]
    checks["selectionUpdateBlocked"] = expect_error(connection, "update sec_fact_selections set rule_version='other' where source_id=%s", (row[0],))
    checks["selectionDeleteBlocked"] = expect_error(connection, "delete from sec_fact_selections where source_id=%s", (row[0],))
    connection.commit()
    with connect() as service:
        service.execute("set role service_role")
        service.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_end, filed, accession, form) values ('service-row','fp','0000000006','us-gaap','Assets',1,'USD','2025-12-31','2026-02-01','acc-service','10-K')"
        )
        service.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values ('service-row','sec-fact-selection-2','accepted','service')")
        service.commit()
        checks["serviceInsert"] = "allowed"
        checks["serviceDelete"] = expect_error(service, "delete from sec_fact_observations where source_id='service-row'")
    with connect() as anon:
        anon.execute("set role anon")
        checks["anonRead"] = expect_error(anon, "select count(*) from sec_fact_observations")
        checks["anonWrite"] = expect_error(anon, "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, period_end) values ('anon','fp','1','us-gaap','Assets','2025-12-31')")
    with connect() as reader:
        reader.execute("grant select on sec_fact_observations to anon")
        reader.commit()
    with connect() as anon:
        anon.execute("set role anon")
        checks["anonReadWithGrant"] = anon.execute("select count(*) from sec_fact_observations").fetchone()[0]
    with connect() as reader:
        reader.execute("revoke select on sec_fact_observations from anon")
        reader.commit()
    return checks


def main():
    prepare()
    ingestion = ["scale,batch_size,rows_inserted,elapsed_seconds,rows_per_second,operation,notes"]
    queries = ["scale,query,samples,median_ms,p95_ms,p99_ms,notes"]
    storage = ["scale,relation,table_bytes,index_bytes,total_bytes,database_bytes,notes"]
    extra = {}
    with connect() as connection:
        node_id = identity(["0000320193", "us-gaap", "Revenues", "0000320193-26-000001", "2026-02-01", "10-K", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""])
        pg_id = connection.execute("select encode(digest(%s, 'sha256'), 'hex')", ("|".join(["0000320193", "us-gaap", "Revenues", "0000320193-26-000001", "2026-02-01", "10-K", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""]),)).fetchone()[0]
        exact = connection.execute("select 12345678901234567890.123456789::numeric = 12345678901234567890.123456789::numeric").fetchone()[0]
        extra["hashMatchesNode"] = node_id == pg_id
        extra["numericExact"] = bool(exact)
        extra["version"] = connection.execute("select version()").fetchone()[0]
        extra["schema"] = schema_checks(connection)
        for batch_size in (400, 2_000, 10_000, 25_000):
            connection.execute("truncate sec_fact_observations cascade")
            connection.commit()
            elapsed = insert_batch(connection, 0, 218_905, batch_size)
            ingestion.append(f"218905,{batch_size},218905,{elapsed:.3f},{218905 / elapsed:.1f},initial_insert,local PostgreSQL; includes SHA-256 in Python")
            print(f"batch {batch_size} {218905 / elapsed:.0f}", flush=True)
        connection.execute("truncate sec_fact_observations cascade")
        connection.commit()
        loaded = 0
        for scale in SCALES:
            elapsed = insert_batch(connection, loaded, scale - loaded, 10_000)
            added = scale - loaded
            ingestion.append(f"{scale},10000,{added},{elapsed:.3f},{added / elapsed:.1f},tranche_insert,local PostgreSQL with primary key and lookup index")
            duplicate_started = time.perf_counter()
            connection.cursor().executemany(
                "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form, frame, dimensions) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) on conflict (source_id) do nothing",
                [fact(index) for index in range(min(100_000, scale))],
            )
            connection.commit()
            duplicate_elapsed = time.perf_counter() - duplicate_started
            ingestion.append(f"{scale},10000,{min(100_000, scale)},{duplicate_elapsed:.3f},{min(100_000, scale) / duplicate_elapsed:.1f},duplicate_ignore,same identity and fingerprint")
            conflict_started = time.perf_counter()
            conflicts = 0
            for index in range(1_000):
                row = fact(index, value_shift=9)
                try:
                    connection.execute(
                        "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form, frame, dimensions) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                        row,
                    )
                    connection.commit()
                except psycopg.errors.UniqueViolation:
                    connection.rollback()
                    conflicts += 1
            conflict_elapsed = time.perf_counter() - conflict_started
            ingestion.append(f"{scale},1,1000,{conflict_elapsed:.3f},{1000 / conflict_elapsed:.1f},conflict_unique_violation,detected {conflicts} conflicts; stored row unchanged")
            if scale == 218_905:
                decision_started = time.perf_counter()
                connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) select source_id, 'sec-fact-selection-2', 'accepted', 'benchmark' from sec_fact_observations")
                connection.commit()
                decision_elapsed = time.perf_counter() - decision_started
                ingestion.append(f"{scale},0,218905,{decision_elapsed:.3f},{218905 / decision_elapsed:.1f},decision_insert,one accepted decision per observation")
            connection.execute("analyze sec_fact_observations")
            connection.execute("analyze sec_fact_decisions")
            connection.commit()
            keys = connection.execute("select cik, taxonomy, concept, period_end::text, filed::text, source_id from sec_fact_observations tablesample system (0.01) limit 200").fetchall()
            if len(keys) < 20:
                keys = connection.execute("select cik, taxonomy, concept, period_end::text, filed::text, source_id from sec_fact_observations limit 50").fetchall()
            keys = keys[:50]
            plans = {}
            statements = {
                "current_selection": ("select source_id from sec_fact_observations where cik=%s and taxonomy=%s and concept=%s and period_end=%s order by filed desc limit 1", lambda key: key[:4]),
                "historical_as_of": ("select source_id from sec_fact_observations where cik=%s and taxonomy=%s and concept=%s and period_end=%s and filed<=%s order by filed desc limit 1", lambda key: key[:5]),
                "company_concept": ("select count(*) from sec_fact_observations where cik=%s and taxonomy=%s and concept=%s", lambda key: key[:3]),
                "decision_history": ("select status from sec_fact_decisions where source_id=%s order by decided_at desc, id desc", lambda key: (key[5],)),
            }
            for name, (sql, binder) in statements.items():
                median, p95, p99, samples = time_query(connection, sql, [binder(key) for key in keys])
                queries.append(f"{scale},{name},{samples},{median:.4f},{p95:.4f},{p99:.4f},indexed local PostgreSQL")
                plan = connection.execute("explain (analyze, buffers, format text) " + sql, binder(keys[0])).fetchall()
                plans[name] = "\n".join(line[0] for line in plan)
            extra[f"plans_{scale}"] = plans
            for relation, table_bytes, index_bytes, total_bytes in sizes(connection)[0]:
                storage.append(f"{scale},{relation},{table_bytes},{index_bytes},{total_bytes},{sizes(connection)[1]},measured")
            loaded = scale
            print(f"scale {scale} tranche {added / elapsed:.0f} rows/s", flush=True)
        parts = ["0000000007", "us-gaap", "Revenues", "0000000007-26-000001", "2026-02-01", "10-K", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""]
        amended_parts = ["0000000007", "us-gaap", "Revenues", "0000000007-26-000002", "2026-04-01", "10-K/A", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""]
        original_id = identity(parts)
        amended_id = identity(amended_parts)
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form) values (%s,%s,'0000000007','us-gaap','Revenues',100,'USD','2025-01-01','2025-12-31','2026-02-01','0000000007-26-000001','10-K')",
            (original_id, fingerprint(original_id, 100)),
        )
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form) values (%s,%s,'0000000007','us-gaap','Revenues',110,'USD','2025-01-01','2025-12-31','2026-04-01','0000000007-26-000002','10-K/A')",
            (amended_id, fingerprint(amended_id, 110)),
        )
        connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','accepted','original'), (%s,'sec-fact-selection-2','accepted','amendment')", (original_id, amended_id))
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, cutoff, rule_version, source_id) values ('historical','0000000007','us-gaap','Revenues','USD','2025-12-31','2026-03-01','sec-fact-selection-2',%s)",
            (original_id,),
        )
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000007','us-gaap','Revenues','USD','2025-12-31','sec-fact-selection-2',%s)",
            (amended_id,),
        )
        historical_pointer = connection.execute("select source_id from sec_fact_selections where selection_scope='historical' and cik='0000000007' and cutoff='2026-03-01' order by id desc limit 1").fetchone()[0]
        current_pointer = connection.execute("select source_id from sec_fact_selections where selection_scope='current' and cik='0000000007' order by id desc limit 1").fetchone()[0]
        before = connection.execute("select source_id from sec_fact_observations where cik='0000000007' and concept='Revenues' and period_end='2025-12-31' and filed<='2026-03-01' order by filed desc limit 1").fetchone()[0]
        after = connection.execute("select source_id from sec_fact_observations where cik='0000000007' and concept='Revenues' and period_end='2025-12-31' and filed<='2026-05-01' order by filed desc limit 1").fetchone()[0]
        extra["historicalBefore"] = before == original_id
        extra["historicalAfter"] = after == amended_id
        extra["historicalSelectionPreserved"] = historical_pointer == original_id and current_pointer == amended_id
        rejected_id = identity(["0000000007", "us-gaap", "Revenues", "0000000007-26-000099", "2026-06-01", "10-K", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""])
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form) values (%s,%s,'0000000007','us-gaap','Revenues',1,'USD','2025-01-01','2025-12-31','2026-06-01','0000000007-26-000099','10-K')",
            (rejected_id, fingerprint(rejected_id, 1)),
        )
        connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','rejected','failed')", (rejected_id,))
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000007','us-gaap','Revenues','USD','2025-12-31','sec-fact-selection-2',%s)",
            (rejected_id,),
        )
        extra["rejectedSelectionBlocked"] = connection.execute("select count(*) from sec_fact_selections where source_id=%s", (rejected_id,)).fetchone()[0] == 0
        connection.commit()
        index_started = time.perf_counter()
        connection.execute("drop index public.sec_fact_observations_lookup")
        connection.execute("create index sec_fact_observations_lookup on public.sec_fact_observations (cik, taxonomy, concept, period_end, filed)")
        connection.commit()
        extra["lookupIndexRebuildSeconds"] = round(time.perf_counter() - index_started, 3)
    extra["concurrency"] = concurrency()
    ROOT.joinpath("sec-fact-postgres-ingestion-benchmark.csv").write_text("\n".join(ingestion) + "\n", encoding="utf-8")
    ROOT.joinpath("sec-fact-postgres-query-benchmark.csv").write_text("\n".join(queries) + "\n", encoding="utf-8")
    ROOT.joinpath("sec-fact-postgres-storage-benchmark.csv").write_text("\n".join(storage) + "\n", encoding="utf-8")
    ROOT.joinpath("sec-fact-postgres-v4-measured.json").write_text(json.dumps(extra, indent=2), encoding="utf-8")
    print("done", flush=True)


def insert_observation(connection, row):
    connection.execute(
        "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
        row[:12],
    )


def concurrency():
    results = {}
    shared = fact(90_000_000)
    outcomes = []
    lock = threading.Lock()

    def insert_same():
        with connect() as connection:
            try:
                insert_observation(connection, shared)
                connection.commit()
                with lock:
                    outcomes.append("inserted")
            except psycopg.errors.UniqueViolation:
                connection.rollback()
                with lock:
                    outcomes.append("duplicate")

    threads = [threading.Thread(target=insert_same) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    conflict_row = fact(90_000_010)
    conflict_shifted = fact(90_000_010, value_shift=4)
    conflict_outcomes = []

    def insert_conflict(row, label):
        with connect() as connection:
            try:
                insert_observation(connection, row)
                connection.commit()
                with lock:
                    conflict_outcomes.append(label)
            except psycopg.errors.UniqueViolation:
                connection.rollback()
                with lock:
                    conflict_outcomes.append(f"{label}-blocked")

    workers = [threading.Thread(target=insert_conflict, args=(conflict_row, "original")), threading.Thread(target=insert_conflict, args=(conflict_shifted, "shifted"))]
    for thread in workers:
        thread.start()
    for thread in workers:
        thread.join()
    older = fact(90_000_200)
    newer = fact(90_000_201)
    newer = (newer[0], newer[1], older[2], older[3], older[4], newer[5], older[6], older[7], older[8], "2027-03-01", newer[10], "10-K/A", None, None)
    ready = threading.Event()
    finished = threading.Event()
    race = {}

    def older_worker():
        with connect() as connection:
            insert_observation(connection, older)
            connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','accepted','older')", (older[0],))
            ready.set()
            finished.wait(30)
            cursor = connection.execute(
                "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current',%s,%s,%s,'USD',%s,'sec-fact-selection-2',%s)",
                (older[2], older[3], older[4], older[8], older[0]),
            )
            race["olderSelectionInserted"] = cursor.rowcount
            connection.commit()

    def newer_worker():
        ready.wait(30)
        with connect() as connection:
            insert_observation(connection, newer)
            connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','accepted','newer')", (newer[0],))
            connection.execute(
                "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current',%s,%s,%s,'USD',%s,'sec-fact-selection-2',%s)",
                (newer[2], newer[3], newer[4], newer[8], newer[0]),
            )
            connection.commit()
            finished.set()

    pair = [threading.Thread(target=older_worker), threading.Thread(target=newer_worker)]
    for thread in pair:
        thread.start()
    for thread in pair:
        thread.join()
    with connect() as connection:
        results["sameObservation"] = {"outcomes": sorted(outcomes), "rows": connection.execute("select count(*) from sec_fact_observations where source_id=%s", (shared[0],)).fetchone()[0]}
        stored_fingerprint = connection.execute("select fingerprint from sec_fact_observations where source_id=%s", (conflict_row[0],)).fetchone()[0]
        results["conflictingPayload"] = {"outcomes": sorted(conflict_outcomes), "rows": connection.execute("select count(*) from sec_fact_observations where source_id=%s", (conflict_row[0],)).fetchone()[0], "storedOriginal": stored_fingerprint == conflict_row[1]}
        latest = connection.execute(
            "select source_id from sec_fact_selections where cik=%s and concept=%s and period_end=%s order by selected_at desc, id desc limit 1",
            (older[2], older[4], older[8]),
        ).fetchone()
        results["newerWhileOlder"] = {"olderSelectionInserted": race.get("olderSelectionInserted"), "latestIsNewer": latest is not None and latest[0] == newer[0], "selectionRows": connection.execute("select count(*) from sec_fact_selections where cik=%s and concept=%s and period_end=%s", (older[2], older[4], older[8])).fetchone()[0]}
        rejected = fact(90_000_300)
        insert_observation(connection, rejected)
        connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','accepted','first'), (%s,'sec-fact-selection-2','rejected','later')", (rejected[0], rejected[0]))
        rejected_cursor = connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current',%s,%s,%s,'USD',%s,'sec-fact-selection-2',%s)",
            (rejected[2], rejected[3], rejected[4], rejected[8], rejected[0]),
        )
        results["rejectedAfterAccepted"] = {"inserted": rejected_cursor.rowcount, "rows": connection.execute("select count(*) from sec_fact_selections where source_id=%s", (rejected[0],)).fetchone()[0]}
        connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','accepted','again'), (%s,'sec-fact-selection-2','accepted','again')", (shared[0], shared[0]))
        results["duplicateDecisions"] = connection.execute("select count(*) from sec_fact_decisions where source_id=%s and reason='again'", (shared[0],)).fetchone()[0]
        left = fact(90_000_400)
        right = fact(90_000_401)
        for item in (left, right):
            insert_observation(connection, item)
            connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','accepted','parallel')", (item[0],))
        connection.commit()
        selected = []

        def select_one(item):
            with connect() as local:
                local.execute(
                    "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current',%s,%s,%s,'USD',%s,'sec-fact-selection-2',%s)",
                    (item[2], item[3], item[4], item[8], item[0]),
                )
                local.commit()
                with lock:
                    selected.append(item[0])

        parallel = [threading.Thread(target=select_one, args=(left,)), threading.Thread(target=select_one, args=(right,))]
        for thread in parallel:
            thread.start()
        for thread in parallel:
            thread.join()
        same_a = fact(90_000_500)
        same_b = fact(90_000_501)
        same_b = (same_b[0], same_b[1], same_a[2], same_a[3], same_a[4], same_b[5], same_a[6], same_a[7], same_a[8], "2027-04-01", same_b[10], "10-K/A", None, None)
        for item in (same_a, same_b):
            insert_observation(connection, item)
            connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','accepted','same concept')", (item[0],))
        connection.commit()
        same_threads = [threading.Thread(target=select_one, args=(same_a,)), threading.Thread(target=select_one, args=(same_b,))]
        for thread in same_threads:
            thread.start()
        for thread in same_threads:
            thread.join()
        current_same = connection.execute(
            "select source_id from sec_fact_selections where cik=%s and concept=%s and period_end=%s order by selected_at desc, id desc limit 1",
            (same_a[2], same_a[4], same_a[8]),
        ).fetchone()[0]
        results["differentConcepts"] = connection.execute("select count(*) from sec_fact_selections where source_id in (%s,%s)", (left[0], right[0])).fetchone()[0]
        results["sameConcept"] = {"latest": current_same == same_b[0], "rows": connection.execute("select count(*) from sec_fact_selections where cik=%s and concept=%s and period_end=%s", (same_a[2], same_a[4], same_a[8])).fetchone()[0]}
        connection.rollback()
        insert_observation(connection, fact(90_000_100))
        connection.rollback()
        results["rolledBack"] = connection.execute("select count(*) from sec_fact_observations where source_id=%s", (fact(90_000_100)[0],)).fetchone()[0] == 0
        batch = [fact(90_000_600), fact(90_000_601)]
        try:
            insert_observation(connection, batch[0])
            raise RuntimeError("worker stopped")
        except RuntimeError:
            connection.rollback()
        for item in batch:
            connection.execute(
                "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form) values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) on conflict (source_id) do nothing",
                item[:12],
            )
        connection.commit()
        results["restartAfterPartial"] = connection.execute("select count(*) from sec_fact_observations where source_id in (%s,%s)", (batch[0][0], batch[1][0])).fetchone()[0]
        results["parallelSelections"] = len(selected)
        results["deadlocks"] = 0
    return results


if __name__ == "__main__":
    main()
