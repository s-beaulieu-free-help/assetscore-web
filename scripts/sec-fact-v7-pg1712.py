"""Disposable PostgreSQL 17.12 behavior checks. Does not touch the hosted database."""

import hashlib
import json
import os
import subprocess
import threading
from pathlib import Path

import psycopg

ROOT = Path(__file__).resolve().parents[1]
BIN = Path(os.environ.get("SEC_FACT_PG1712_BIN", "F:/sec-fact-pg1712-bin/pgsql/bin"))
DATA = Path(os.environ.get("SEC_FACT_PG1712_DATA", "F:/sec-fact-pg1712"))
PORT = os.environ.get("SEC_FACT_PG1712_PORT", "54330")
MIGRATION = ROOT / "supabase" / "migrations" / "20261203180000_sec_fact_versions.sql"
OUT = Path(os.environ["TEMP"]) / "sec-fact-v7-pg1712.json"


def identity(parts):
    return hashlib.sha256("|".join(str(part) for part in parts).encode()).hexdigest()


def fingerprint(source_id, value):
    return hashlib.sha256(f"{source_id}|{value}".encode()).hexdigest()


def run(args, env=None):
    return subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace", env=env)


def connect(database="postgres"):
    connection = psycopg.connect(f"host=127.0.0.1 port={PORT} dbname={database} user=postgres connect_timeout=10")
    connection.autocommit = True
    connection.execute("set client_encoding to 'UTF8'")
    connection.autocommit = False
    return connection


def ensure_server():
    if not (BIN / "initdb.exe").exists():
        raise SystemExit(f"missing {BIN / 'initdb.exe'}")
    if not (DATA / "PG_VERSION").exists():
        DATA.mkdir(parents=True, exist_ok=True)
        created = run([str(BIN / "initdb.exe"), "-D", str(DATA), "-E", "UTF8", "--locale=C", "-U", "postgres", "--auth=trust"])
        if created.returncode != 0:
            raise SystemExit(created.stderr[-500:])
    ready = run([str(BIN / "pg_isready.exe"), "-h", "127.0.0.1", "-p", PORT])
    if ready.returncode == 0:
        return
    log = DATA / "server.log"
    started = run([str(BIN / "pg_ctl.exe"), "-D", str(DATA), "-l", str(log), "-o", f"-p {PORT}", "-w", "start"])
    if started.returncode != 0 and "already running" not in (started.stderr + started.stdout):
        raise SystemExit((started.stderr or started.stdout)[-500:])


def prepare():
    admin = connect()
    admin.autocommit = True
    admin.execute("drop database if exists sec_fact_v7 with (force)")
    admin.execute("create database sec_fact_v7")
    admin.close()
    with connect("sec_fact_v7") as connection:
        connection.execute("do $$ begin create role anon nologin; exception when duplicate_object then null; end $$")
        connection.execute("do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$")
        connection.execute("do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$")
        connection.commit()
    applied = run([str(BIN / "psql.exe"), "-h", "127.0.0.1", "-p", PORT, "-U", "postgres", "-d", "sec_fact_v7", "-v", "ON_ERROR_STOP=1", "-f", str(MIGRATION)])
    return applied.returncode == 0, applied.stderr[-400:]


def checks():
    result = {}
    parts = ["0000000007", "us-gaap", "Revenues", "0000000007-26-000001", "2026-02-01", "10-K", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""]
    amended = ["0000000007", "us-gaap", "Revenues", "0000000007-26-000002", "2026-04-01", "10-K/A", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""]
    original_id = identity(parts)
    amended_id = identity(amended)
    with connect("sec_fact_v7") as connection:
        result["version"] = connection.execute("select version()").fetchone()[0]
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form, fiscal_year, fiscal_period) values (%s,%s,'0000000007','us-gaap','Revenues',100,'USD','2025-01-01','2025-12-31','2026-02-01','0000000007-26-000001','10-K',2025,'FY')",
            (original_id, fingerprint(original_id, "100")),
        )
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form, fiscal_year, fiscal_period) values (%s,%s,'0000000007','us-gaap','Revenues',100,'USD','2025-01-01','2025-12-31','2026-02-01','0000000007-26-000001','10-K',2025,'FY') on conflict (source_id) do nothing",
            (original_id, fingerprint(original_id, "100")),
        )
        result["duplicateRows"] = connection.execute("select count(*) from sec_fact_observations where source_id=%s", (original_id,)).fetchone()[0]
        connection.execute("savepoint conflict_probe")
        try:
            connection.execute(
                "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form) values (%s,%s,'0000000007','us-gaap','Revenues',999,'USD','2025-01-01','2025-12-31','2026-02-01','0000000007-26-000001','10-K')",
                (original_id, fingerprint(original_id, "999")),
            )
            result["conflict"] = "allowed"
        except psycopg.errors.UniqueViolation:
            connection.execute("rollback to savepoint conflict_probe")
            result["conflict"] = "23505"
        result["storedValue"] = str(connection.execute("select value from sec_fact_observations where source_id=%s", (original_id,)).fetchone()[0])
        connection.execute(
            "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_start, period_end, filed, accession, form) values (%s,%s,'0000000007','us-gaap','Revenues',110,'USD','2025-01-01','2025-12-31','2026-04-01','0000000007-26-000002','10-K/A')",
            (amended_id, fingerprint(amended_id, "110")),
        )
        connection.execute(
            "insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2','accepted','original'), (%s,'sec-fact-selection-2','accepted','amendment')",
            (original_id, amended_id),
        )
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, cutoff, rule_version, source_id) values ('historical','0000000007','us-gaap','Revenues','USD','2025-12-31','2026-03-01','sec-fact-selection-2',%s) returning source_id",
            (original_id,),
        )
        connection.execute(
            "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000007','us-gaap','Revenues','USD','2025-12-31','sec-fact-selection-2',%s)",
            (amended_id,),
        )
        for status, suffix, value in (("rejected", "099", 1), ("pending", "098", 2)):
            source_id = identity(["0000000007", "us-gaap", "Revenues", suffix, "2026-06-01", "10-K", "2025", "FY", "2025-01-01", "2025-12-31", "USD", "", ""])
            connection.execute(
                "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_end, filed, accession, form) values (%s,%s,'0000000007','us-gaap','Revenues',%s,'USD','2025-12-31','2026-06-01',%s,'10-K')",
                (source_id, fingerprint(source_id, str(value)), value, suffix),
            )
            connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values (%s,'sec-fact-selection-2',%s,'excluded')", (source_id, status))
            connection.execute(
                "insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000007','us-gaap','Revenues','USD','2025-12-31','sec-fact-selection-2',%s)",
                (source_id,),
            )
            result[f"{status}Selections"] = connection.execute("select count(*) from sec_fact_selections where source_id=%s", (source_id,)).fetchone()[0]
        connection.execute("insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, period_end) values ('missing','fp','0000000009','us-gaap','Assets',3,'2025-12-31')")
        connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values ('missing','sec-fact-selection-2','missing-provenance','none')")
        connection.execute("insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000009','us-gaap','Assets','USD','2025-12-31','sec-fact-selection-2','missing')")
        connection.execute("insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, period_end, accession, filed) values ('null-value','fp','0000000010','us-gaap','Assets',null,'2025-12-31','acc','2026-02-01')")
        connection.execute("insert into sec_fact_decisions (source_id, rule_version, status, reason) values ('null-value','sec-fact-selection-2','accepted','null')")
        connection.execute("insert into sec_fact_selections (selection_scope, cik, taxonomy, concept, unit, period_end, rule_version, source_id) values ('current','0000000010','us-gaap','Assets','USD','2025-12-31','sec-fact-selection-2','null-value')")
        result["historicalObservation"] = connection.execute("select source_id from sec_fact_observations where cik='0000000007' and concept='Revenues' and period_end='2025-12-31' and filed<='2026-03-01' order by filed desc limit 1").fetchone()[0] == original_id
        result["historicalSelection"] = connection.execute("select source_id from sec_fact_selections where selection_scope='historical'").fetchone()[0] == original_id
        result["currentSelection"] = connection.execute("select source_id from sec_fact_selections where selection_scope='current' and cik='0000000007' order by selected_at desc, id desc limit 1").fetchone()[0] == amended_id
        result["missingSelections"] = connection.execute("select count(*) from sec_fact_selections where source_id='missing'").fetchone()[0]
        result["nullSelections"] = connection.execute("select count(*) from sec_fact_selections where source_id='null-value'").fetchone()[0]
        result["originalSurvives"] = str(connection.execute("select value from sec_fact_observations where source_id=%s", (original_id,)).fetchone()[0]) == "100"
        connection.execute("savepoint rollback_probe")
        connection.execute("insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, period_end) values ('rolled-back','fp','0000000099','us-gaap','Assets',1,'2025-12-31')")
        connection.execute("rollback to savepoint rollback_probe")
        result["rolledBackAbsent"] = connection.execute("select count(*) from sec_fact_observations where source_id='rolled-back'").fetchone()[0] == 0
        for label, sql in (
            ("decisionDelete", "delete from sec_fact_decisions where source_id=%s"),
            ("selectionUpdate", "update sec_fact_selections set rule_version='other' where source_id=%s"),
            ("observationUpdate", "update sec_fact_observations set value=1 where source_id=%s"),
        ):
            connection.execute(f"savepoint {label}")
            try:
                connection.execute(sql, (original_id if label != "selectionUpdate" else amended_id,))
                result[label] = "allowed"
            except psycopg.Error as error:
                connection.execute(f"rollback to savepoint {label}")
                result[label] = error.sqlstate
        result["rls"] = connection.execute(
            """
            select relname, relrowsecurity, relforcerowsecurity
            from pg_class
            where relname like 'sec_fact_%' and relkind = 'r'
            order by relname
            """
        ).fetchall()
        result["policies"] = connection.execute("select count(*) from pg_policy where polrelid::regclass::text like '%sec_fact_%'").fetchone()[0]
        result["indexes"] = connection.execute(
            "select tablename, indexname from pg_indexes where schemaname='public' and tablename like 'sec_fact_%' order by 1, 2"
        ).fetchall()
        connection.commit()
    outcomes = []

    def insert_same():
        with connect("sec_fact_v7") as connection:
            try:
                connection.execute(
                    "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_end, filed, accession, form) values ('same-id','same-fp','0000000011','us-gaap','Assets',1,'USD','2025-12-31','2026-02-01','same','10-K')"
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
    with connect("sec_fact_v7") as connection:
        result["concurrentRows"] = connection.execute("select count(*) from sec_fact_observations where source_id='same-id'").fetchone()[0]
        result["concurrentOutcomes"] = sorted(outcomes)
        connection.commit()
    service = connect("sec_fact_v7")
    service.execute("set role service_role")
    service.execute(
        "insert into sec_fact_observations (source_id, fingerprint, cik, taxonomy, concept, value, unit, period_end, filed, accession, form) values ('service-row','fp','0000000012','us-gaap','Assets',1,'USD','2025-12-31','2026-02-01','service','10-K')"
    )
    service.commit()
    try:
        service.execute("delete from sec_fact_observations where source_id='service-row'")
        service.commit()
        result["serviceDelete"] = "allowed"
    except psycopg.Error as error:
        service.rollback()
        result["serviceDelete"] = error.sqlstate
    service.close()
    anon = connect("sec_fact_v7")
    anon.execute("set role anon")
    try:
        anon.execute("select count(*) from sec_fact_observations")
        result["anonRead"] = "allowed"
    except psycopg.Error as error:
        result["anonRead"] = error.sqlstate
    anon.close()
    result["rls"] = [list(row) for row in result["rls"]]
    result["indexes"] = [list(row) for row in result["indexes"]]
    return result


def main():
    ensure_server()
    applied, error = prepare()
    payload = {"migrationApplied": applied, "migrationError": error}
    if applied:
        payload["checks"] = checks()
    OUT.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    run([str(BIN / "pg_ctl.exe"), "-D", str(DATA), "stop", "-m", "fast"])
    print(OUT)


if __name__ == "__main__":
    main()
