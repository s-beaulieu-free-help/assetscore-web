"""Read-only hosted catalog through the REST API. Does not run SQL."""

import json
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = Path(__import__("os").environ["TEMP"]) / "sec-fact-v7-hosted.json"


def load_env():
    env = {}
    for line in (ROOT / ".env.local").read_text(encoding="utf-8").splitlines():
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            env[key] = value.strip().strip('"')
    return env


def call(base, key, path, accept="application/json", extra=None):
    headers = {"apikey": key, "Authorization": f"Bearer {key}", "Accept": accept}
    if extra:
        headers.update(extra)
    request = urllib.request.Request(base + path, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()


def main():
    env = load_env()
    base = env["NEXT_PUBLIC_SUPABASE_URL"].rstrip("/")
    key = env["SUPABASE_SERVICE_ROLE_KEY"]
    anon = env["NEXT_PUBLIC_SUPABASE_ANON_KEY"]
    status, headers, body = call(base, key, "/rest/v1/", "application/openapi+json")
    document = json.loads(body.decode("utf-8")) if status == 200 else {}
    definitions = document.get("definitions") or {}
    wanted = [
        "sec_fact_observations", "sec_fact_decisions", "sec_fact_selections", "sec_fact_conflicts", "sec_statement_facts",
    ]
    tables = {}
    for name in wanted:
        definition = definitions.get(name) or {}
        properties = definition.get("properties") or {}
        required = definition.get("required") or []
        tables[name] = {
            "exposed": name in definitions,
            "required": required,
            "columns": {
                column: {"type": value.get("type"), "format": value.get("format"), "description": value.get("description"), "default": value.get("default")}
                for column, value in properties.items()
            },
        }
    counts = {}
    probes = {
        "sec_fact_observations": "source_id",
        "sec_fact_decisions": "id",
        "sec_fact_selections": "id",
        "sec_fact_conflicts": "id",
        "sec_statement_facts": "ticker",
    }
    for table, column in probes.items():
        code, response_headers, payload = call(
            base, key, f"/rest/v1/{table}?select={column}&limit=0", extra={"Prefer": "count=exact"},
        )
        counts[table] = {"status": code, "contentRange": response_headers.get("Content-Range"), "body": payload[:180].decode("utf-8", "replace")}
    catalog = {}
    for path in ["/rest/v1/rpc/version", "/rest/v1/pg_indexes?select=indexname&limit=1", "/rest/v1/cron.job?select=jobid&limit=1"]:
        code, _, payload = call(base, key, path)
        catalog[path] = {"status": code, "body": payload[:180].decode("utf-8", "replace")}
    anon_code, _, anon_body = call(base, anon, "/rest/v1/sec_statement_facts?select=ticker&limit=1")
    result = {
        "openapiStatus": status,
        "info": document.get("info"),
        "definitionNames": sorted(definitions),
        "paths": sorted((document.get("paths") or {})),
        "tables": tables,
        "counts": counts,
        "catalog": catalog,
        "anonStatementFacts": {"status": anon_code, "body": anon_body[:240].decode("utf-8", "replace")},
        "server": headers.get("Server") or headers.get("server"),
    }
    OUT.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(OUT)


if __name__ == "__main__":
    main()
