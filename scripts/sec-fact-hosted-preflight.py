import hashlib
import os
import subprocess
import threading
from pathlib import Path

import psycopg

PORT = int(os.environ.get("SEC_FACT_PORT", "54329"))
ROOT = Path("supabase/migrations")
LEGACY = Path(os.environ["TEMP"]) / "sec-fact-legacy.sql"
RECONCILE = ROOT / "20261203175900_sec_fact_hosted_reconcile.sql"
V4 = ROOT / "20261203180000_sec_fact_versions.sql"
PSQL = Path(os.environ.get("SEC_FACT_PSQL", str(Path(os.environ["TEMP"]) / "sec-fact-pg" / "pgsql" / "bin" / "psql.exe")))
ADMIN = f"host=127.0.0.1 port={PORT} dbname=postgres user=postgres"
RESULTS = {}


def connect(database):
    connection = psycopg.connect(f"host=127.0.0.1 port={PORT} dbname={database} user=postgres")
    connection.autocommit = True
    connection.execute("set client_encoding to 'UTF8'")
    connection.autocommit = False
    return connection


def psql(database, path):
    completed = subprocess.run(
        [str(PSQL), "-h", "127.0.0.1", "-p", str(PORT), "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", "-f", str(path)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    return completed.returncode, completed.stderr


def recreate(name):
    admin = psycopg.connect(ADMIN)
    admin.autocommit = True
    admin.execute(f"drop database if exists {name} with (force)")
    admin.execute(f"create database {name}")
    admin.close()
    with connect(name) as connection:
        connection.execute("do $$ begin create role anon nologin; exception when duplicate_object then null; end $$")
        connection.execute("do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$")
        connection.execute("do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$")
        connection.execute(
            "create table public.sec_statement_facts (ticker text, concept text, period_end date, method text, retrieved_at timestamptz, validation_status text)"
        )
        connection.commit()


def signature(connection, table):
    row = connection.execute(
        """
        select coalesce(string_agg(column_name || ':' || udt_name || ':' || is_nullable, ',' order by column_name), '')
        from information_schema.columns
        where table_schema = 'public' and table_name = %s
        """,
        (table,),
    ).fetchone()
    return row[0]


def identity(parts):
    return hashlib.sha256("|".join(parts).encode()).hexdigest()


def fingerprint(source_id, value):
    return hashlib.sha256(f"{source_id}|{value}".encode()).hexdigest()


def expect_failure(database, label):
    code, error = psql(database, RECONCILE)
    RESULTS[label] = {"failed": code != 0, "mentions": "exception" in error.lower() or "ERROR" in error}


def behavior(database):
    checks = {}
    parts = ["0000000007", "us-gaap", "Revenues", "0000000007-26-000001", "2026-02-01", "10-K", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""]
    amended = ["0000000007", "us-gaap", "Revenues", "0000000007-26-000002", "2026-04-01", "10-K/A", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""]
    original_id = identity(parts)
    amended_id = identity(amended)
    with connect(database) as connection:
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form) values (%s,%s,'0000000007','us-gaap','Revenues',100,'USD','2025-01-01','2025-12-31','2026-02-01','0000000007-26-000001','10-K')",
            (original_id, fingerprint(original_id, 100)),
        )
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form) values (%s,%s,'0000000007','us-gaap','Revenues',100,'USD','2025-01-01','2025-12-31','2026-02-01','0000000007-26-000001','10-K') on conflict (source_id) do nothing",
            (original_id, fingerprint(original_id, 100)),
        )
        checks["duplicateRows"] = connection.execute("select count(*) from sec_fact_observations where source_id=%s", (original_id,)).fetchone()[0]
        connection.execute("savepoint conflict_probe")
        try:
            connection.execute(
                "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form) values (%s,%s,'0000000007','us-gaap','Revenues',999,'USD','2025-01-01','2025-12-31','2026-02-01','0000000007-26-000001','10-K')",
                (original_id, fingerprint(original_id, 999)),
            )
            connection.execute("release savepoint conflict_probe")
            checks["conflict"] = "allowed"
        except psycopg.errors.UniqueViolation:
            connection.execute("rollback to savepoint conflict_probe")
            checks["conflict"] = "23505"
        checks["stored"] = str(connection.execute("select value from sec_fact_observations where source_id=%s", (original_id,)).fetchone()[0])
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form) values (%s,%s,'0000000007','us-gaap','Revenues',110,'USD','2025-01-01','2025-12-31','2026-04-01','0000000007-26-000002','10-K/A')",
            (amended_id, fingerprint(amended_id, 110)),
        )
        connection.execute(
            "insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','accepted','original'), (%s,'sec-fact-selection-2','accepted','amendment')",
            (original_id, amended_id),
        )
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, cutoff, rule_version, source_id) values ('historical','0000000007','us-gaap','Revenues','USD','2025-12-31','2026-03-01','sec-fact-selection-2',%s)",
            (original_id,),
        )
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000007','us-gaap','Revenues','USD','2025-12-31','sec-fact-selection-2',%s)",
            (amended_id,),
        )
        rejected_id = identity(["0000000007", "us-gaap", "Revenues", "0000000007-26-000099", "2026-06-01", "10-K", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""])
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_end, filed, accession, form) values (%s,%s,'0000000007','us-gaap','Revenues',1,'USD','2025-12-31','2026-06-01','0000000007-26-000099','10-K')",
            (rejected_id, fingerprint(rejected_id, 1)),
        )
        connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','rejected','failed')", (rejected_id,))
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000007','us-gaap','Revenues','USD','2025-12-31','sec-fact-selection-2',%s)",
            (rejected_id,),
        )
        pending_id = identity(["0000000008", "us-gaap", "Assets", "pending", "2026-02-01", "10-K", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""])
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_end, filed, accession, form) values (%s,%s,'0000000008','us-gaap','Assets',2,'USD','2025-12-31','2026-02-01','pending','10-K')",
            (pending_id, fingerprint(pending_id, 2)),
        )
        connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','pending','wait')", (pending_id,))
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000008','us-gaap','Assets','USD','2025-12-31','sec-fact-selection-2',%s)",
            (pending_id,),
        )
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, period_end) values ('missing','fp','0000000009','us-gaap','Assets',3,'2025-12-31')"
        )
        connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values ('missing','sec-fact-selection-2','missing-provenance','none')")
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000009','us-gaap','Assets','USD','2025-12-31','sec-fact-selection-2','missing')"
        )
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, period_end, accession, filed) values ('null-value','fp','0000000010','us-gaap','Assets',null,'2025-12-31','acc','2026-02-01')"
        )
        connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values ('null-value','sec-fact-selection-2','accepted','null')")
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000010','us-gaap','Assets','USD','2025-12-31','sec-fact-selection-2','null-value')"
        )
        checks["historical"] = connection.execute("select source_id from sec_fact_observations where cik='0000000007' and concept='Revenues' and period_end='2025-12-31' and filed<='2026-03-01' order by filed desc limit 1").fetchone()[0] == original_id
        checks["historicalSelection"] = connection.execute("select source_id from sec_fact_selections where selection_scope='historical' and cutoff='2026-03-01'").fetchone()[0] == original_id
        checks["currentSelection"] = connection.execute("select source_id from sec_fact_selections where selection_scope='current' and cik='0000000007' order by id desc limit 1").fetchone()[0] == amended_id
        checks["rejectedRows"] = connection.execute("select count(*) from sec_fact_selections where source_id=%s", (rejected_id,)).fetchone()[0]
        checks["pendingRows"] = connection.execute("select count(*) from sec_fact_selections where source_id=%s", (pending_id,)).fetchone()[0]
        checks["missingRows"] = connection.execute("select count(*) from sec_fact_selections where source_id='missing'").fetchone()[0]
        checks["nullRows"] = connection.execute("select count(*) from sec_fact_selections where source_id='null-value'").fetchone()[0]
        connection.execute("savepoint decision_probe")
        try:
            connection.execute("delete from sec_fact_decisions where source_id=%s", (original_id,))
            connection.execute("release savepoint decision_probe")
            checks["decisionDelete"] = "allowed"
        except psycopg.Error as error:
            connection.execute("rollback to savepoint decision_probe")
            checks["decisionDelete"] = error.sqlstate
        connection.execute("savepoint selection_probe")
        try:
            connection.execute("update sec_fact_selections set rule_version='other' where source_id=%s", (amended_id,))
            connection.execute("release savepoint selection_probe")
            checks["selectionUpdate"] = "allowed"
        except psycopg.Error as error:
            connection.execute("rollback to savepoint selection_probe")
            checks["selectionUpdate"] = error.sqlstate
        connection.commit()
    outcomes = []

    def insert_same():
        with connect(database) as connection:
            try:
                connection.execute(
                    "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_end, filed, accession, form) values (%s,%s,'0000000011','us-gaap','Assets',1,'USD','2025-12-31','2026-02-01','same','10-K')",
                    ("same-id", "same-fp"),
                )
                connection.commit()
                outcomes.append("inserted")
            except psycopg.errors.UniqueViolation:
                connection.rollback()
                outcomes.append("duplicate")

    threads = [threading.Thread(target=insert_same) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    with connect(database) as connection:
        checks["concurrentRows"] = connection.execute("select count(*) from sec_fact_observations where source_id='same-id'").fetchone()[0]
        checks["concurrentOutcomes"] = sorted(outcomes)
        service = connect(database)
        service.execute("set role service_role")
        service.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_end, filed, accession, form) values ('service-row','fp','0000000012','us-gaap','Assets',1,'USD','2025-12-31','2026-02-01','service','10-K')"
        )
        service.commit()
        try:
            service.execute("delete from sec_fact_observations where source_id='service-row'")
            service.commit()
            checks["serviceDelete"] = "allowed"
        except psycopg.Error as error:
            service.rollback()
            checks["serviceDelete"] = error.sqlstate
        anon = connect(database)
        anon.execute("set role anon")
        try:
            anon.execute("select count(*) from sec_fact_observations")
            checks["anonRead"] = "allowed"
        except psycopg.Error as error:
            checks["anonRead"] = error.sqlstate
        service.close()
        anon.close()
    return checks


def main():
    recreate("sec_fact_state_a")
    legacy_code, legacy_error = psql("sec_fact_state_a", LEGACY)
    RESULTS["legacyApplied"] = legacy_code == 0
    if legacy_error and legacy_code != 0:
        RESULTS["legacyError"] = legacy_error[-500:]
    code, error = psql("sec_fact_state_a", RECONCILE)
    RESULTS["stateA"] = code == 0
    if code != 0:
        RESULTS["stateAError"] = error[-1500:]
    else:
        with connect("sec_fact_state_a") as connection:
            RESULTS["stateAColumns"] = {
                "observations": signature(connection, "sec_fact_observations"),
                "conflicts": signature(connection, "sec_fact_conflicts"),
                "legacyStillEmpty": connection.execute("select count(*) from sec_fact_observations_legacy_v2").fetchone()[0] == 0,
            }
            connection.commit()
        RESULTS["behavior"] = behavior("sec_fact_state_a")
        second, second_error = psql("sec_fact_state_a", RECONCILE)
        RESULTS["stateB"] = second == 0
        if second != 0:
            RESULTS["stateBError"] = second_error[-1500:]
        with connect("sec_fact_state_a") as connection:
            before = connection.execute("select count(*) from sec_fact_observations").fetchone()[0]
            connection.commit()
        third, third_error = psql("sec_fact_state_a", V4)
        RESULTS["v4AfterReconcile"] = third == 0
        if third != 0:
            RESULTS["v4Error"] = third_error[-800:]
        with connect("sec_fact_state_a") as connection:
            RESULTS["rowsPreserved"] = connection.execute("select count(*) from sec_fact_observations").fetchone()[0] == before
            connection.commit()

    recreate("sec_fact_abort_rows")
    psql("sec_fact_abort_rows", LEGACY)
    with connect("sec_fact_abort_rows") as connection:
        connection.execute(
            "insert into sec_fact_observations (source_id, cik, taxonomy, concept, period_end) values ('row','0000000001','us-gaap','Assets','2025-12-31')"
        )
        connection.commit()
    expect_failure("sec_fact_abort_rows", "abortRows")
    with connect("sec_fact_abort_rows") as connection:
        RESULTS["abortRows"]["fingerprintAbsent"] = "fingerprint" not in signature(connection, "sec_fact_observations")
        RESULTS["abortRows"]["rowRemains"] = connection.execute("select count(*) from sec_fact_observations").fetchone()[0] == 1
        RESULTS["abortRows"]["conflictsAbsent"] = connection.execute("select to_regclass('public.sec_fact_conflicts')").fetchone()[0] is None
        connection.commit()

    recreate("sec_fact_abort_column")
    psql("sec_fact_abort_column", LEGACY)
    with connect("sec_fact_abort_column") as connection:
        connection.execute("alter table sec_fact_observations add column unexpected text")
        connection.commit()
    expect_failure("sec_fact_abort_column", "abortColumn")
    with connect("sec_fact_abort_column") as connection:
        RESULTS["abortColumn"]["unexpectedRemains"] = "unexpected" in signature(connection, "sec_fact_observations")
        RESULTS["abortColumn"]["conflictsAbsent"] = connection.execute("select to_regclass('public.sec_fact_conflicts')").fetchone()[0] is None
        connection.commit()

    recreate("sec_fact_abort_index")
    psql("sec_fact_abort_index", LEGACY)
    with connect("sec_fact_abort_index") as connection:
        connection.execute("create index sec_fact_observations_extra on sec_fact_observations (ticker)")
        connection.commit()
    expect_failure("sec_fact_abort_index", "abortIndex")
    with connect("sec_fact_abort_index") as connection:
        RESULTS["abortIndex"]["extraRemains"] = connection.execute("select to_regclass('public.sec_fact_observations_extra')").fetchone()[0] is not None
        connection.commit()

    recreate("sec_fact_abort_view")
    psql("sec_fact_abort_view", LEGACY)
    with connect("sec_fact_abort_view") as connection:
        connection.execute("create view sec_fact_observations_view as select source_id from sec_fact_observations")
        connection.commit()
    expect_failure("sec_fact_abort_view", "abortView")
    with connect("sec_fact_abort_view") as connection:
        RESULTS["abortView"]["viewRemains"] = connection.execute("select to_regclass('public.sec_fact_observations_view')").fetchone()[0] is not None
        RESULTS["abortView"]["conflictsAbsent"] = connection.execute("select to_regclass('public.sec_fact_conflicts')").fetchone()[0] is None
        connection.commit()

    recreate("sec_fact_abort_fresh")
    expect_failure("sec_fact_abort_fresh", "abortFresh")
    with connect("sec_fact_abort_fresh") as connection:
        RESULTS["abortFresh"]["observationsAbsent"] = connection.execute("select to_regclass('public.sec_fact_observations')").fetchone()[0] is None
        connection.commit()

    print(RESULTS)


if __name__ == "__main__":
    main()
