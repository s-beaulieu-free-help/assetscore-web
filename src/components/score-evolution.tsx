import { evolutionSeries, scoreDirection, type ScoreObservation } from "@/lib/score-history";
import { scoreTextClass } from "@/lib/score";

export function ScoreEvolution({ rows }: { rows: ScoreObservation[] }) {
  const series = evolutionSeries(rows);
  const direction = scoreDirection(series);
  if (series.length < 2 || !direction) return null;
  const width = 640;
  const height = 220;
  const pad = { left: 36, right: 16, top: 16, bottom: 28 };
  const plotWidth = width - pad.left - pad.right;
  const plotHeight = height - pad.top - pad.bottom;
  const xFor = (index: number) => pad.left + (series.length === 1 ? plotWidth / 2 : (index / (series.length - 1)) * plotWidth);
  const yFor = (score: number) => pad.top + ((100 - score) / 100) * plotHeight;
  const path = series.map((row, index) => `${index === 0 ? "M" : "L"} ${xFor(index).toFixed(1)} ${yFor(row.score).toFixed(1)}`).join(" ");
  const first = series[0];
  const last = series[series.length - 1];
  const version = series[0]?.methodologyVersion;
  const sentence =
    direction.label === "stable"
      ? `The stored Methodology ${version} AssetScore is stable, within 5 points, from ${first.score} on ${first.asOf} to ${last.score} on ${last.asOf}.`
      : `The stored Methodology ${version} AssetScore is ${direction.label}, ${direction.change > 0 ? "up" : "down"} ${Math.abs(direction.change)} from ${first.score} on ${first.asOf} to ${last.score} on ${last.asOf}.`;

  return (
    <div className="mt-4">
      <svg viewBox={`0 0 ${width} ${height}`} className="h-52 w-full" role="img" aria-label={sentence}>
        {[0, 25, 50, 75, 100].map((tick) => (
          <g key={tick}>
            <line x1={pad.left} x2={width - pad.right} y1={yFor(tick)} y2={yFor(tick)} stroke="rgba(243,244,246,0.08)" />
            <text x={pad.left - 8} y={yFor(tick) + 4} textAnchor="end" fill="#8b929e" fontSize="11">
              {tick}
            </text>
          </g>
        ))}
        <path d={path} fill="none" stroke="rgba(243,244,246,0.55)" strokeWidth="2" />
        {series.map((row, index) => (
          <circle key={`${row.asOf}-${row.methodologyVersion}`} cx={xFor(index)} cy={yFor(row.score)} r="4.5" className={scoreTextClass(row.score)} fill="currentColor" />
        ))}
      </svg>
      <p className="mt-3 max-w-2xl text-sm leading-6 text-muted">{sentence} The chart uses only the latest methodology series. Earlier methodology rows stay in the table and are not plotted. Missing days are not filled in. This describes stored scores, not a forecast.</p>
    </div>
  );
}
