import type { PortfolioAnalysis } from "@/lib/portfolio-quality";
import type { Pillar } from "@/lib/score";
import { scoreStory } from "@/lib/score-story";

function escapeHtml(value: string) {
  return value.replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character] ?? character);
}

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font-family:Georgia,serif;color:#12140c;background:#fff;margin:2rem;line-height:1.5}h1{font-size:1.6rem}h2{font-size:1.1rem;margin-top:1.5rem}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:0.35rem 0.6rem 0.35rem 0;border-bottom:1px solid #ddd}p.note{color:#444;font-size:0.9rem}</style></head><body>${body}<p class="note">AssetScore provides informational analysis only. It does not provide investment advice, and this report is not a recommendation to buy or sell.</p></body></html>`;
}

export function companyReportHtml(stock: {
  ticker: string;
  name: string;
  price: number | null;
  score: number | null;
  band: string | null;
  metrics: { label: string; value: string; hint: string }[];
  pillars: Pillar[];
}) {
  const story = scoreStory(stock.pillars);
  const list = (items: string[]) => (items.length ? `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : "<p>None in this band.</p>");
  const body = `
    <h1>${escapeHtml(stock.name)} (${escapeHtml(stock.ticker)})</h1>
    <p>AssetScore ${stock.score ?? "unavailable"}${stock.band ? ` · ${escapeHtml(stock.band)}` : ""}. Price ${stock.price == null ? "unavailable" : escapeHtml(String(stock.price))} US dollars.</p>
    <p>${escapeHtml(story.summary)}</p>
    <h2>Pillars</h2>
    <table><tbody>${stock.pillars.map((pillar) => `<tr><th>${escapeHtml(pillar.label)}</th><td>${pillar.score ?? "—"}</td><td>${escapeHtml(pillar.note)}</td></tr>`).join("")}</tbody></table>
    <h2>Financial indicators</h2>
    <table><tbody>${stock.metrics.map((metric) => `<tr><th>${escapeHtml(metric.label)}</th><td>${escapeHtml(metric.value)}</td><td>${escapeHtml(metric.hint)}</td></tr>`).join("")}</tbody></table>
    <h2>Strengths</h2>
    ${list(story.strengths.map((pillar) => `${pillar.label} ${pillar.score}. ${pillar.why ?? ""}`.trim()))}
    <h2>Weaknesses</h2>
    ${list(story.weaknesses.map((pillar) => `${pillar.label} ${pillar.score}. ${pillar.why ?? ""}`.trim()))}
  `;
  return page(`${stock.ticker} AssetScore report`, body);
}

export function portfolioReportHtml(name: string, analysis: PortfolioAnalysis) {
  const score = (value: number | null) => (value == null ? "unavailable" : String(value));
  const body = `
    <h1>${escapeHtml(name)}</h1>
    <p>Overall ${score(analysis.overall.score)}${analysis.overall.band ? ` · ${escapeHtml(analysis.overall.band)}` : ""}. Company quality ${score(analysis.company.score)}. Construction ${score(analysis.construction.score)}.</p>
    ${analysis.report.map((sentence) => `<p>${escapeHtml(sentence)}</p>`).join("")}
    <h2>Holdings</h2>
    <table><tbody>${analysis.positions.map((row) => `<tr><th>${escapeHtml(row.ticker)}</th><td>${row.allocation.toFixed(1)}%</td></tr>`).join("")}</tbody></table>
    <h2>Pillar averages</h2>
    <table><tbody>${analysis.company.pillars.map((pillar) => `<tr><th>${escapeHtml(pillar.label)}</th><td>${pillar.score ?? "—"}</td></tr>`).join("")}</tbody></table>
    <h2>Strongest holdings</h2>
    ${analysis.company.strongest.length ? `<ul>${analysis.company.strongest.map((row) => `<li>${escapeHtml(row.ticker)} ${row.score} · ${row.allocation.toFixed(1)}%</li>`).join("")}</ul>` : "<p>Not available.</p>"}
    <h2>Weakest holdings</h2>
    ${analysis.company.weakest.length ? `<ul>${analysis.company.weakest.map((row) => `<li>${escapeHtml(row.ticker)} ${row.score} · ${row.allocation.toFixed(1)}%</li>`).join("")}</ul>` : "<p>Not available.</p>"}
  `;
  return page(`${name} portfolio report`, body);
}
