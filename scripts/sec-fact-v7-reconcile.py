"""Extract the facts present in the scoring rule and absent from the first scoring file."""

import csv
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / "shadow" / "sec" / "cache" / "companyfacts"
OUT = ROOT / "shadow" / "marketstack" / "reports" / "sec-fact-3027-reconciliation-v7.csv"
SUMMARY = Path(__import__("os").environ["TEMP"]) / "sec-fact-v7-reconcile.json"

FIRST_FILE = {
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
RULE = FIRST_FILE | {
    "LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities",
    "Borrowings",
}
REASON = "different scoring inclusion rule"


def canon(value):
    return "" if value is None else str(value)


def identity(parts):
    return hashlib.sha256("|".join(parts).encode()).hexdigest()


def fingerprint(source_id, value):
    return hashlib.sha256(f"{source_id}|{value}".encode()).hexdigest()


def main():
    first = rule = gap = 0
    by_concept = {}
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with OUT.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow([
            "cik", "namespace", "concept", "accession", "filed", "period_start", "period_end",
            "unit", "frame", "dimensions", "source_id", "fingerprint", "classification", "reason",
        ])
        for path in sorted(CACHE.glob("*.json")):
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
                            in_first = concept in FIRST_FILE
                            in_rule = concept in RULE
                            if in_first:
                                first += 1
                            if in_rule:
                                rule += 1
                            if not in_rule or in_first:
                                continue
                            gap += 1
                            by_concept[f"{taxonomy}:{concept}"] = by_concept.get(f"{taxonomy}:{concept}", 0) + 1
                            value = format(row["val"], ".15g") if isinstance(row["val"], float) else str(row["val"])
                            observed_dimensions = canon(row.get("dimensions") or row.get("segment"))
                            parts = [
                                cik, taxonomy, concept, canon(row.get("accn")), canon(row.get("filed"))[:10],
                                canon(row.get("form")), canon(row.get("fy")), canon(row.get("fp")),
                                canon(row.get("start")), row["end"], canon(unit), canon(row.get("frame")), "",
                            ]
                            source_id = identity(parts)
                            writer.writerow([
                                cik, taxonomy, concept, canon(row.get("accn")), canon(row.get("filed"))[:10],
                                canon(row.get("start")), row["end"], canon(unit), canon(row.get("frame")), observed_dimensions,
                                source_id, fingerprint(source_id, value), REASON if not observed_dimensions else "different unit or dimension",
                                "calculateMetrics can select this debt fallback; the first scoring file omitted the concept name",
                            ])
    summary = {"firstFileFacts": first, "ruleFacts": rule, "gapFacts": gap, "byConcept": by_concept}
    SUMMARY.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
