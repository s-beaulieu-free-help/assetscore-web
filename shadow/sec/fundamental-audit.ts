import type { SecFact } from "./facts.ts";

export const AUDIT_VERSION = "sec-fundamental-readiness-1";
export const CUTOFF = "2026-12-02";

export function factsAsOf(facts: SecFact[], cutoff = CUTOFF) {
  return facts.filter((fact) => fact.filed.slice(0, 10) <= cutoff);
}

export function agrees(left: number | null, right: number | null) {
  if (left == null || right == null || !Number.isFinite(left) || !Number.isFinite(right)) return false;
  const gap = Math.abs(left - right);
  return gap <= 0.005 || (right !== 0 && gap / Math.abs(right) <= 0.015);
}

export type AuditClass = "A" | "B" | "C" | "D";

export function classifyCalculated(sec: number | null, published: number | null, reliable: boolean): AuditClass {
  if (!reliable || sec == null) return "C";
  if (published == null) return "B";
  return agrees(sec, published) ? "A" : "B";
}
