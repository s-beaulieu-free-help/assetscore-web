import hashlib
import os
import sqlite3
import time

SCALES = [218_905, 1_000_000, 5_000_000, 13_024_252]
CONCEPTS = [f"Concept{index:02d}" for index in range(40)]
ROOT = os.path.join(os.environ.get("TEMP", "."), "sec-fact-bench")
os.makedirs(ROOT, exist_ok=True)


def identity(parts):
    return hashlib.sha256("|".join(parts).encode()).hexdigest()


def fingerprint(source_id, value):
    return hashlib.sha256(f"{source_id}|{value}".encode()).hexdigest()


def fact(index):
    company = index % 518
    concept = CONCEPTS[(index // 518) % 40]
    year = 2009 + ((index // (518 * 40)) % 17)
    period_end = f"{year}-12-31"
    period_start = f"{year}-01-01"
    filed = f"{year + 1}-02-15"
    accession = f"{index:012d}"
    value = (index % 50_000) + 1
    parts = ["{:010d}".format(company), "us-gaap", concept, accession, filed, "10-K", str(year), "FY", period_start, period_end, "USD", "", ""]
    source_id = identity(parts)
    return (
        source_id,
        fingerprint(source_id, value),
        f"{company:010d}",
        "us-gaap",
        concept,
        value,
        "USD",
        period_start,
        period_end,
        filed,
        accession,
        "10-K",
    )


def prepare(path):
    if os.path.exists(path):
        os.remove(path)
    connection = sqlite3.connect(path)
    connection.execute("PRAGMA journal_mode=WAL")
    connection.execute("PRAGMA synchronous=NORMAL")
    connection.execute("PRAGMA temp_store=MEMORY")
    connection.execute(
        """
        create table observations (
          source_id text primary key,
          fingerprint text not null,
          cik text not null,
          taxonomy text not null,
          concept text not null,
          value integer not null,
          unit text not null,
          period_start text not null,
          period_end text not null,
          filed text not null,
          accession text not null,
          form text not null
        )
        """
    )
    connection.execute(
        """
        create table decisions (
          id integer primary key,
          source_id text not null,
          decided_at text not null,
          status text not null
        )
        """
    )
    return connection


def insert_rows(connection, count, batch_size):
    started = time.perf_counter()
    pending = []
    inserted = 0
    keys = []
    for index in range(count):
        row = fact(index)
        pending.append(row)
        if index % 10_000 == 0:
            keys.append((row[2], row[3], row[4], row[8], row[9], row[0]))
        if len(pending) >= batch_size:
            connection.executemany("insert into observations values (?,?,?,?,?,?,?,?,?,?,?,?)", pending)
            inserted += len(pending)
            pending.clear()
    if pending:
        connection.executemany("insert into observations values (?,?,?,?,?,?,?,?,?,?,?,?)", pending)
        inserted += len(pending)
    connection.commit()
    elapsed = time.perf_counter() - started
    return inserted, elapsed, keys


def duplicate_pass(connection, count):
    sample = min(100_000, count)
    started = time.perf_counter()
    pending = []
    skipped = 0
    for index in range(sample):
        row = fact(index)
        pending.append(row)
        if len(pending) >= 10_000:
            connection.executemany("insert or ignore into observations values (?,?,?,?,?,?,?,?,?,?,?,?)", pending)
            skipped += len(pending)
            pending.clear()
    if pending:
        connection.executemany("insert or ignore into observations values (?,?,?,?,?,?,?,?,?,?,?,?)", pending)
        skipped += len(pending)
    connection.commit()
    elapsed = time.perf_counter() - started
    return skipped, elapsed


def add_decisions(connection, count):
    sample = min(count, 200_000 if count > 1_000_000 else count)
    started = time.perf_counter()
    pending = []
    for index in range(sample):
        row = fact(index)
        pending.append((index + 1, row[0], row[9], "accepted"))
        if len(pending) >= 10_000:
            connection.executemany("insert into decisions values (?,?,?,?)", pending)
            pending.clear()
    if pending:
        connection.executemany("insert into decisions values (?,?,?,?)", pending)
    connection.commit()
    connection.execute("create index if not exists decisions_source on decisions(source_id, decided_at)")
    connection.commit()
    return sample, time.perf_counter() - started


def percentile(values, fraction):
    ordered = sorted(values)
    position = min(len(ordered) - 1, max(0, round((len(ordered) - 1) * fraction)))
    return ordered[position]


def time_query(connection, sql, keys, binder):
    samples = []
    cursor = connection.cursor()
    for key in keys[:200]:
        started = time.perf_counter()
        cursor.execute(sql, binder(key))
        cursor.fetchone()
        samples.append((time.perf_counter() - started) * 1000)
    return percentile(samples, 0.5), percentile(samples, 0.95), len(samples)


def main():
    scale_lines = ["scale,engine,batch_size,rows_inserted,elapsed_seconds,rows_per_second,duplicate_rows,duplicate_elapsed_seconds,duplicate_rows_per_second,database_bytes,lookup_index_bytes,payload_bytes,write_amplification,decision_rows,notes"]
    query_lines = ["scale,query,samples,median_ms,p95_ms,notes"]
    batch_notes = []
    small_path = os.path.join(ROOT, "batch.db")
    for batch_size in (400, 2_000, 10_000):
        connection = prepare(small_path)
        inserted, elapsed, _keys = insert_rows(connection, 218_905, batch_size)
        rate = inserted / elapsed
        batch_notes.append(f"{batch_size}:{rate:.0f}")
        connection.close()
        print(f"batch {batch_size} {rate:.0f} rows/s", flush=True)
    for scale in SCALES:
        path = os.path.join(ROOT, f"scale-{scale}.db")
        connection = prepare(path)
        before = os.path.getsize(path)
        inserted, elapsed, keys = insert_rows(connection, scale, 10_000)
        after_table = os.path.getsize(path)
        connection.execute("create index observations_lookup on observations(cik, taxonomy, concept, period_end, filed)")
        connection.commit()
        after_index = os.path.getsize(path)
        duplicates, duplicate_elapsed = duplicate_pass(connection, scale)
        decision_rows, _decision_elapsed = add_decisions(connection, scale)
        connection.execute("pragma wal_checkpoint(truncate)")
        database_bytes = os.path.getsize(path)
        payload_bytes = inserted * 180
        lookup_index_bytes = max(0, after_index - after_table)
        rate = inserted / elapsed
        duplicate_rate = duplicates / duplicate_elapsed if duplicate_elapsed else 0
        note = "sqlite WAL synchronous=NORMAL; not Supabase Postgres"
        if scale > 1_000_000:
            note += f"; decisions sampled at {decision_rows}"
        scale_lines.append(",".join(str(item) for item in [
            scale, "sqlite3", 10_000, inserted, f"{elapsed:.3f}", f"{rate:.1f}", duplicates, f"{duplicate_elapsed:.3f}", f"{duplicate_rate:.1f}",
            database_bytes, lookup_index_bytes, payload_bytes, f"{database_bytes / payload_bytes:.3f}", decision_rows, note,
        ]))
        current_sql = "select source_id from observations where cik=? and taxonomy=? and concept=? and period_end=? order by filed desc limit 1"
        historical_sql = "select source_id from observations where cik=? and taxonomy=? and concept=? and period_end=? and filed<=? order by filed desc limit 1"
        decision_sql = "select status from decisions where source_id=? order by decided_at desc limit 5"
        median, p95, samples = time_query(connection, current_sql, keys, lambda key: key[:4])
        query_lines.append(f"{scale},current_selection,{samples},{median:.4f},{p95:.4f},sqlite indexed lookup")
        median, p95, samples = time_query(connection, historical_sql, keys, lambda key: (*key[:4], key[4]))
        query_lines.append(f"{scale},historical_as_of,{samples},{median:.4f},{p95:.4f},sqlite indexed lookup with filed cutoff")
        median, p95, samples = time_query(connection, decision_sql, keys, lambda key: (key[5],))
        query_lines.append(f"{scale},decision_history,{samples},{median:.4f},{p95:.4f},sqlite indexed lookup")
        connection.close()
        print(f"scale {scale} {rate:.0f} rows/s db {database_bytes}", flush=True)
    print("BATCH " + " ".join(batch_notes), flush=True)
    report = os.path.join("shadow", "marketstack", "reports")
    with open(os.path.join(report, "sec-fact-scale-benchmark.csv"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(scale_lines) + "\n")
    with open(os.path.join(report, "sec-fact-query-benchmark.csv"), "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(query_lines) + "\n")


if __name__ == "__main__":
    main()
