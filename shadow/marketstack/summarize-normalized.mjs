import { readFileSync } from "node:fs";

const rows = JSON.parse(readFileSync(new URL("./reports/normalized-universe.json", import.meta.url), "utf8"));
const ok = rows.filter((row) => row.splitClose);
const failed = rows.filter((row) => !row.splitClose);
const near = (left, right, tolerance) => left != null && right != null && (Math.abs(left - right) <= 0.05 || Math.abs(left - right) / Math.abs(right) <= tolerance);
const complete = ok.filter((row) => {
  if (!row.fmpEarliest || !row.earliest) return false;
  const startGap = Math.abs(Date.parse(row.earliest) - Date.parse(row.fmpEarliest)) / 86400000;
  const endGap = Math.abs(Date.parse(row.latest) - Date.parse(row.fmpLatest)) / 86400000;
  return startGap <= 10 && endGap <= 5 && row.common >= Math.min(row.bars, 1) * 0.98;
});
const exceptions = ok.filter((row) => row.splitClose.rate < 0.99).map((row) => ({
  symbol: row.symbol,
  raw: Number((row.rawClose.rate * 100).toFixed(1)),
  split: Number((row.splitClose.rate * 100).toFixed(1)),
  max: Number((row.splitClose.max * 100).toFixed(1)),
  bars: row.bars,
  earliest: row.earliest,
  actions: row.adjustments.map((event) => `${event.publishedDate}:${event.factor}:${event.action}:${event.effectiveDate}`).join(" "),
  gaps: row.gapsOver5Days,
  duplicates: row.duplicates,
}));
exceptions.sort((a, b) => a.split - b.split);
console.log(JSON.stringify({
  tested: rows.length,
  failed: failed.map((row) => ({ symbol: row.symbol, error: row.error })),
  complete: complete.length,
  tenYearBars: ok.filter((row) => row.bars >= 2400).length,
  split99: ok.filter((row) => row.splitClose.rate >= 0.99).length,
  ohlc99: ok.filter((row) => row.splitOhlc.rate >= 0.99).length,
  raw99: ok.filter((row) => row.rawClose.rate >= 0.99).length,
  dividend99: ok.filter((row) => row.dividendClose.rate >= 0.99).length,
  splitVolume95: ok.filter((row) => row.volume.rate >= 0.95).length,
  vendorVolume95: ok.filter((row) => row.vendorVolume.rate >= 0.95).length,
  highWithin1: ok.filter((row) => near(row.msRange.high, row.fmpRange.high, 0.01)).length,
  lowWithin1: ok.filter((row) => near(row.msRange.low, row.fmpRange.low, 0.01)).length,
  scoreEqualFmp: ok.filter((row) => row.msRange.score === row.fmpRange.score).length,
  scoreWithin1Fmp: ok.filter((row) => row.msRange.score != null && Math.abs(row.msRange.score - row.fmpRange.score) <= 1).length,
  duplicateRows: ok.filter((row) => row.duplicates > 0).length,
  longGaps: ok.filter((row) => row.gapsOver5Days > 2).map((row) => `${row.symbol}:${row.gapsOver5Days}`).slice(0, 30),
}, null, 2));
console.log("EXCEPTIONS");
for (const row of exceptions) console.log(`${row.symbol}\traw ${row.raw}\tsplit ${row.split}\tmax ${row.max}%\t${row.actions}\tgaps ${row.gaps}`);
