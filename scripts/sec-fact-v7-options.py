import json
import urllib.error
import urllib.request
from pathlib import Path

env = {}
for line in Path(".env.local").read_text(encoding="utf-8").splitlines():
    if line and not line.startswith("#") and "=" in line:
        key, value = line.split("=", 1)
        env[key] = value.strip().strip('"')
base = env["NEXT_PUBLIC_SUPABASE_URL"].rstrip("/")
for name, key in (("service", env["SUPABASE_SERVICE_ROLE_KEY"]), ("anon", env["NEXT_PUBLIC_SUPABASE_ANON_KEY"])):
    for table in ("sec_fact_observations", "sec_fact_decisions", "sec_fact_selections", "sec_statement_facts"):
        request = urllib.request.Request(
            f"{base}/rest/v1/{table}",
            method="OPTIONS",
            headers={"apikey": key, "Authorization": f"Bearer {key}"},
        )
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                print(name, table, response.status, response.headers.get("Allow") or response.headers.get("Access-Control-Allow-Methods"))
        except urllib.error.HTTPError as error:
            print(name, table, error.code, error.read()[:160].decode("utf-8", "replace"))
