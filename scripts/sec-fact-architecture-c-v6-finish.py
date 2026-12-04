import csv
import importlib.util
import json
import os
from collections import Counter
from pathlib import Path

os.environ["SEC_FACT_PORT"] = "5432"
MODULE = Path(__file__).resolve().parent / "sec-fact-architecture-c-v6.py"
spec = importlib.util.spec_from_file_location("sec_fact_v6", MODULE)
v6 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(v6)

ROOT = Path(__file__).resolve().parents[1]
CSV = ROOT / "shadow" / "marketstack" / "reports" / "sec-fact-concept-inclusion-v6.csv"
OUT = Path(os.environ["TEMP"]) / "sec-fact-v6-results.json"
SPEC = ROOT / "shadow" / "marketstack" / "reports" / "health-debt-approved-mapping-spec.json"


def counts():
    numeric = scoring = supabase = 0
    with CSV.open(encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            count = int(row["fact_count"])
            numeric += count
            if row["scoring"] == "yes":
                scoring += count
            if row["supabase"] == "yes":
                supabase += count
    return numeric, scoring, supabase


def main():
    spec = json.loads(SPEC.read_text(encoding="utf-8"))
    approved_components = set()
    approved_strings = Counter()
    for item in spec["approved"]:
        approved_strings[item["concept"]] += 1
        for part in item["concept"].split("+"):
            approved_components.add(part)
    numeric, scoring, supabase = counts()
    result = {
        "hosted": v6.hosted(v6.load_env()),
        "spec": {
            "version": spec["specificationVersion"],
            "active": spec["active"],
            "approved": len(spec["approved"]),
            "rejected": [item["ticker"] for item in spec["rejected"]],
            "approvedConceptStrings": dict(approved_strings),
            "approvedComponents": sorted(approved_components),
            "componentsOutsideScoring": sorted(approved_components - v6.SCORING),
        },
        "extractFromCsv": {"numericFacts": numeric, "scoringFacts": scoring, "supabaseFacts": supabase},
        "archive": v6.archive_check(numeric),
        "reconstruction": v6.reconstruction(),
        "batches": v6.batches(),
        "budget": v6.budget(supabase, numeric),
        "scoringOnlyBudget": v6.budget(scoring, numeric),
    }
    OUT.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(OUT)


if __name__ == "__main__":
    main()
