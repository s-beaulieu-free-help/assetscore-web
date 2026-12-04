import urllib.error
import urllib.request
from pathlib import Path

env = {}
for line in Path(".env.local").read_text(encoding="utf-8").splitlines():
    if line and not line.startswith("#") and "=" in line:
        key, value = line.split("=", 1)
        env[key] = value.strip().strip('"')
base = env["NEXT_PUBLIC_SUPABASE_URL"].rstrip("/")
key = env["NEXT_PUBLIC_SUPABASE_ANON_KEY"]
for table, column in (
    ("sec_fact_observations", "source_id"),
    ("sec_fact_decisions", "id"),
    ("sec_fact_selections", "id"),
    ("sec_statement_facts", "ticker"),
):
    request = urllib.request.Request(
        f"{base}/rest/v1/{table}?select={column}&limit=0",
        headers={"apikey": key, "Authorization": f"Bearer {key}", "Prefer": "count=exact"},
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            print(table, response.status, response.headers.get("Content-Range"))
    except urllib.error.HTTPError as error:
        print(table, error.code, error.read()[:220].decode("utf-8", "replace"))
