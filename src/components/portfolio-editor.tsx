"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useEffect, useRef, useState } from "react";
import {
  percentWeights,
  portfolioPositions,
  positiveNumber,
  roundMoney,
  type AllocationStrategy,
  type InputMode,
} from "@/lib/portfolio-allocation";
import { holdingAllocationWrite, holdingAmountWrite, holdingInsertWrite } from "@/lib/portfolio-holding-write";
import { DeletionNotice } from "@/components/deletion-notice";
import { deletionConfirmation, performDeletion } from "@/lib/portfolio-deletion";
import { allocationTotal } from "@/lib/portfolio-score";
import { scoreTextClass } from "@/lib/score";
import { createSupabaseBrowser } from "@/lib/supabase/browser";
import { formatMoney, parseTicker } from "@/lib/stocks";

export type HoldingView = {
  id: string;
  ticker: string;
  allocation: number;
  amount: number | null;
  shares: number | null;
  provisionalShares?: number | null;
  shareNotice?: string | null;
  freezePrice?: number | null;
  freezePriceDate?: string | null;
  freezeSource?: string | null;
  freezeCurrency?: string | null;
  freezeExchange?: string | null;
  freezeKnown?: boolean;
  price: number | null;
  name: string;
  score: number | null;
  band: string | null;
  pillars: { label: string; score: number | null }[];
  sector: string | null;
  industry: string | null;
  isEtf: boolean;
  statementDate: string | null;
};

const inputClass =
  "h-11 rounded-xl border border-line bg-white/[0.03] px-3 text-sm text-foreground outline-none focus:border-white/20";

export function PortfolioEditor({
  id,
  name,
  status,
  canEdit,
  holdings,
  inputMode,
  strategy,
  baseValue,
}: {
  id: string;
  name: string;
  status: string;
  canEdit: boolean;
  holdings: HoldingView[];
  inputMode: InputMode;
  strategy: AllocationStrategy;
  baseValue: number | null;
}) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [readyToAdd, setReadyToAdd] = useState(false);
  const [adjustingSetup, setAdjustingSetup] = useState(false);
  const [mode, setMode] = useState(inputMode);
  const [plan, setPlan] = useState(strategy);
  const modeRef = useRef(inputMode);
  const planRef = useRef(strategy);
  useEffect(() => {
    modeRef.current = inputMode;
    planRef.current = strategy;
    setMode(inputMode);
    setPlan(strategy);
  }, [inputMode, strategy]);
  useEffect(() => {
    try {
      if (sessionStorage.getItem(`portfolio-setup:${id}`) === "1") setReadyToAdd(true);
    } catch {
      // Private browsing can block session storage. The setup step stays visible.
    }
  }, [id]);
  const total = allocationTotal(holdings.map((holding) => holding.allocation));
  const remaining = Math.max(0, Math.round((100 - total) * 10000) / 10000);
  const locked = status === "complete";
  const editable = canEdit && !locked;
  const positions = portfolioPositions(holdings, { mode, strategy: plan, baseValue });
  const dollarTotal = holdings.reduce((sum, holding) => sum + (holding.amount ?? 0), 0);

  async function run(task: () => PromiseLike<{ error: { message: string; code?: string } | null }>, success: string, after?: () => void) {
    setPending(true);
    setMessage("");
    const result = await task();
    setPending(false);
    if (result.error) {
      const preservation = result.error.code === "55000" && result.error.message === "portfolio_guard: legacy share count is preserved";
      setMessage(preservation
        ? "The stored share count is preserved and was not recalculated."
        : result.error.message);
      return;
    }
    after?.();
    setMessage(success);
    router.refresh();
  }

  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextName = String(new FormData(event.currentTarget).get("name") ?? "").trim();
    if (!nextName) return;
    const supabase = createSupabaseBrowser();
    await run(
      () => supabase.from("portfolios").update({ name: nextName }).eq("id", id),
      "Portfolio name saved.",
    );
  }

  function chooseMode(next: InputMode) {
    modeRef.current = next;
    setMode(next);
    void persistSetup();
  }

  function chooseStrategy(next: AllocationStrategy) {
    planRef.current = next;
    setPlan(next);
    void persistSetup();
  }

  async function persistSetup() {
    const nextMode = modeRef.current;
    const nextPlan = planRef.current;
    const supabase = createSupabaseBrowser();
    const { error } = await supabase
      .from("portfolios")
      .update({ input_mode: nextMode, allocation_strategy: nextPlan })
      .eq("id", id);
    if (error) {
      setMessage(error.message);
      return;
    }
    if (modeRef.current !== nextMode || planRef.current !== nextPlan) await persistSetup();
  }

  async function addStock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const ticker = parseTicker(String(data.get("ticker") ?? ""));
    const entered = Number(data.get("allocation"));
    if (!ticker) {
      setMessage("Use a US ticker such as AAPL or MSFT.");
      return;
    }
    if (!Number.isFinite(entered) || entered <= 0 || (mode === "percent" && entered > 100)) {
      setMessage(mode === "percent" ? "Allocation must be greater than 0 and no more than 100%." : "Enter a dollar amount greater than zero.");
      return;
    }
    await persistSetup();
    const supabase = createSupabaseBrowser();
    await run(async () => {
      const amount = modeRef.current === "dollar" ? roundMoney(entered) : null;
      const priorAmounts = holdings.map((holding) => holding.amount);
      const weights =
        modeRef.current === "dollar" && amount && priorAmounts.every((value) => value != null && value > 0)
          ? percentWeights([...(priorAmounts as number[]), amount])
          : null;
      const allocation = modeRef.current === "percent" ? entered : (weights?.[weights.length - 1] ?? 100);
      let result = await supabase.from("portfolio_stocks").insert(holdingInsertWrite({
        portfolio_id: id,
        ticker,
        allocation,
        amount,
        shares: null,
        freezeColumnsAvailable: holdings[0]?.freezeKnown !== false,
      }));
      if (result.error) {
        const legacy = await supabase.from("portfolio_stocks").insert({ portfolio_id: id, ticker, allocation });
        if (legacy.error) return result;
        result = legacy;
      }
      if (result.error) return result;
      if (weights) {
        for (let index = 0; index < holdings.length; index += 1) {
          const updated = await supabase.from("portfolio_stocks").update({ allocation: weights[index] }).eq("id", holdings[index].id);
          if (updated.error) return updated;
        }
      }
      form.reset();
      return result;
    }, `${ticker} added.`);
  }

  async function savePosition(holdingId: string, entered: number) {
    const holding = holdings.find((item) => item.id === holdingId);
    if (!holding) return;
    if (!Number.isFinite(entered) || entered <= 0 || (mode === "percent" && entered > 100)) {
      setMessage(mode === "percent" ? "Allocation must be greater than 0 and no more than 100%." : "Enter a dollar amount greater than zero.");
      return;
    }
    const supabase = createSupabaseBrowser();
    if (mode === "percent") {
      await run(
        () => supabase.from("portfolio_stocks").update(holdingAllocationWrite(entered)).eq("id", holdingId),
        "Allocation saved.",
      );
      return;
    }
    const amount = roundMoney(entered);
    const payload = holdingAmountWrite(holding, amount, null, holding.freezeKnown !== false);
    if (!payload) {
      setMessage("The stored share count is preserved and was not recalculated.");
      return;
    }
    await run(async () => {
      const saved = await supabase.from("portfolio_stocks").update(payload).eq("id", holdingId);
      if (saved.error) return saved;
      const amounts = holdings.map((item) => (item.id === holdingId ? amount : item.amount));
      if (amounts.some((value) => value == null || !(value > 0))) return saved;
      const weights = percentWeights(amounts as number[]);
      if (!weights) return saved;
      for (let index = 0; index < holdings.length; index += 1) {
        const updated = await supabase.from("portfolio_stocks").update({ allocation: weights[index] }).eq("id", holdings[index].id);
        if (updated.error) return updated;
      }
      return saved;
    }, "Amount saved.");
  }

  async function removeHolding(holdingId: string) {
    if (!window.confirm(deletionConfirmation("Remove this stock from the portfolio?"))) return;
    const supabase = createSupabaseBrowser();
    setPending(true);
    setMessage("");
    const outcome = await performDeletion(
      "holding",
      () => supabase.from("portfolio_stocks").delete().eq("id", holdingId).select("id"),
      holdingId,
    );
    setPending(false);
    if (outcome.status !== "deleted") {
      setMessage(outcome.message);
      return;
    }
    setMessage("Stock removed.");
    router.refresh();
  }

  async function complete() {
    if (mode === "dollar") {
      if (holdings.length === 0 || holdings.some((holding) => !(holding.amount != null && holding.amount > 0))) {
        setMessage("Enter a dollar amount for every holding before marking the portfolio complete.");
        return;
      }
    } else if (Math.round(total * 10000) !== 1_000_000) {
      setMessage(`Allocations total ${total.toFixed(2)}%. The remaining ${remaining.toFixed(2)}% must be assigned first.`);
      return;
    }
    const supabase = createSupabaseBrowser();
    await run(async () => {
      if (mode === "dollar") {
        const weights = percentWeights(holdings.map((holding) => holding.amount as number));
        if (weights) {
          for (let index = 0; index < holdings.length; index += 1) {
            const updated = await supabase.from("portfolio_stocks").update({ allocation: weights[index] }).eq("id", holdings[index].id);
            if (updated.error) return updated;
          }
        }
      }
      return supabase.rpc("complete_portfolio", { p_portfolio_id: id });
    }, "Portfolio marked complete.", () => {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#portfolio-overall`);
    });
  }

  async function reopen() {
    const supabase = createSupabaseBrowser();
    await run(() => supabase.from("portfolios").update({ status: "draft" }).eq("id", id), "Portfolio reopened as a draft.");
  }

  const setup = (
    <PortfolioSetup mode={mode} plan={plan} editable={editable} onMode={chooseMode} onStrategy={chooseStrategy} />
  );

  async function confirmSetup() {
    await persistSetup();
    try {
      sessionStorage.setItem(`portfolio-setup:${id}`, "1");
    } catch {
      // Continuing still opens the stock form.
    }
    setReadyToAdd(true);
    setAdjustingSetup(false);
  }

  if (canEdit && !locked && (adjustingSetup || (holdings.length === 0 && !readyToAdd))) {
    return (
      <div className="mt-8 flex w-full justify-center">
        <section className="w-full max-w-3xl rounded-3xl border border-accent/70 bg-card p-8 text-left shadow-[0_0_0_1px_rgba(215,242,92,0.14)]">
          <p className="text-center font-mono text-[11px] tracking-[0.2em] text-accent uppercase">Next step</p>
          <h2 className="mt-3 text-center text-3xl font-medium tracking-[-0.04em]">Set up this portfolio</h2>
          <p className="mx-auto mt-3 max-w-xl text-center text-sm leading-6 text-muted">
            {holdings.length === 0
              ? "Choose how amounts are entered, and whether the weights stay targets or follow the market. Then add the first stock."
              : "Choose how amounts are entered, and whether the weights stay targets or follow the market. Existing holdings stay in place."}
          </p>
          <div className="mt-6">
            <PortfolioSetup mode={mode} plan={plan} editable={editable} bare onMode={chooseMode} onStrategy={chooseStrategy} />
          </div>
          <div className="mt-6 flex justify-center">
            <button type="button" onClick={confirmSetup} className="h-12 rounded-full bg-accent px-6 text-sm font-medium text-ink">
              Continue
            </button>
          </div>
          <form onSubmit={rename} className="mx-auto mt-6 flex max-w-sm flex-col gap-3 sm:flex-row">
            <input name="name" defaultValue={name} aria-label="Portfolio name" className={`${inputClass} flex-1 text-center sm:text-left`} />
            <button type="submit" className="h-11 rounded-full border border-line px-5 text-sm text-muted">
              Rename
            </button>
          </form>
          <p aria-live="polite" className="mt-4 min-h-5 text-center text-[13px] leading-5 text-muted">
            {message}
          </p>
        </section>
      </div>
    );
  }

  if (canEdit && !locked && holdings.length >= 1) {
    const allocationReady =
      mode === "dollar"
        ? holdings.every((holding) => holding.amount != null && holding.amount > 0)
        : Math.round(total * 10000) === 1_000_000;
    return (
      <div className="mt-8 flex w-full flex-col items-center">
        <section className="w-full max-w-lg rounded-3xl border border-accent/70 bg-card p-8 text-center shadow-[0_0_0_1px_rgba(215,242,92,0.14)]">
          <p className="font-mono text-[11px] tracking-[0.2em] text-accent uppercase">Next step</p>
          <h2 className="mt-3 text-3xl font-medium tracking-[-0.04em]">Add another stock</h2>
          <p className="mt-3 text-sm leading-6 text-muted">
            {mode === "dollar"
              ? "Enter the next ticker and the dollars invested in it. Keep adding stocks until you mark the portfolio complete."
              : "Enter the next ticker and the share of this portfolio it represents. Keep adding stocks until you mark the portfolio complete."}
          </p>
          <ul className="mx-auto mt-6 max-w-sm divide-y divide-line text-left text-sm">
            {holdings.map((holding) => (
              <li key={holding.id} className="flex items-center justify-between gap-3 py-2">
                <span className="font-medium">{holding.ticker}</span>
                <span className="font-mono text-xs tabular-nums text-muted">
                  {mode === "dollar" ? (holding.amount == null ? "—" : formatMoney(holding.amount)) : `${holding.allocation.toFixed(2)}%`}
                </span>
                <button type="button" onClick={() => void removeHolding(holding.id)} className="text-xs text-muted hover:text-foreground">
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <form onSubmit={addStock} className="mx-auto mt-6 flex max-w-sm flex-col gap-3">
            <input name="ticker" autoFocus placeholder="Ticker, such as MSFT" aria-label="Ticker" className={`${inputClass} text-center`} />
            <input
              name="allocation"
              type="number"
              min="0"
              max={mode === "percent" ? "100" : undefined}
              step="any"
              placeholder={mode === "dollar" ? "Dollars invested" : "Allocation %"}
              aria-label={mode === "dollar" ? "Dollars invested" : "Allocation percent"}
              className={`${inputClass} text-center`}
            />
            <button type="submit" disabled={pending} className="h-12 rounded-full bg-accent px-5 text-sm font-medium text-ink">
              Add stock
            </button>
          </form>
          <p className="mt-4 text-sm text-muted">
            {mode === "dollar" ? "Percentages are calculated from the dollar amounts." : `Remaining allocation: ${remaining.toFixed(2)}%`}
          </p>
          <p className="mt-3 text-sm leading-6 text-muted">
            Allocation {allocationReady ? "is complete" : "is still open"}. Portfolio status is Draft until you mark it complete.
          </p>
          <button
            type="button"
            onClick={() => void complete()}
            disabled={pending || !allocationReady}
            className="mt-4 inline-flex h-11 items-center rounded-full bg-foreground px-5 text-sm font-medium text-background disabled:cursor-not-allowed disabled:opacity-40"
          >
            Mark portfolio complete
          </button>
          <button
            type="button"
            onClick={() => setAdjustingSetup(true)}
            className="mt-4 block w-full text-sm text-muted hover:text-foreground"
          >
            Change setup
          </button>
          <p aria-live="polite" className="mt-4 min-h-5 text-[13px] leading-5 text-muted">
            {message}
          </p>
        </section>
      </div>
    );
  }

  if (canEdit && !locked && holdings.length === 0) {
    return (
      <div className="mt-8 flex w-full flex-col items-center">
        <section className="w-full max-w-lg rounded-3xl border border-accent/70 bg-card p-8 text-center shadow-[0_0_0_1px_rgba(215,242,92,0.14)]">
          <p className="font-mono text-[11px] tracking-[0.2em] text-accent uppercase">Next step</p>
          <h2 className="mt-3 text-3xl font-medium tracking-[-0.04em]">Add a stock</h2>
          <p className="mt-3 text-sm leading-6 text-muted">
            {mode === "dollar"
              ? "Enter a US ticker and the dollars invested in it."
              : "Enter a US ticker and the share of this portfolio it represents."}
          </p>
          <form onSubmit={addStock} className="mx-auto mt-6 flex max-w-sm flex-col gap-3">
            <input name="ticker" autoFocus placeholder="Ticker, such as AAPL" aria-label="Ticker" className={`${inputClass} text-center`} />
            <input
              name="allocation"
              type="number"
              min="0"
              max={mode === "percent" ? "100" : undefined}
              step="any"
              placeholder={mode === "dollar" ? "Dollars invested" : "Allocation %"}
              aria-label={mode === "dollar" ? "Dollars invested" : "Allocation percent"}
              className={`${inputClass} text-center`}
            />
            <button type="submit" disabled={pending} className="h-12 rounded-full bg-accent px-5 text-sm font-medium text-ink">
              Add stock
            </button>
          </form>
          <p className="mt-4 text-sm text-muted">
            {mode === "dollar" ? "Percentages are calculated from the dollar amounts." : `Remaining allocation: ${remaining.toFixed(2)}%`}
          </p>
          <form onSubmit={rename} className="mx-auto mt-6 flex max-w-sm flex-col gap-3 sm:flex-row">
            <input name="name" defaultValue={name} aria-label="Portfolio name" className={`${inputClass} flex-1 text-center sm:text-left`} />
            <button type="submit" className="h-11 rounded-full border border-line px-5 text-sm text-muted">
              Rename
            </button>
          </form>
          <button
            type="button"
            onClick={() => {
              try {
                sessionStorage.removeItem(`portfolio-setup:${id}`);
              } catch {
                // Returning to setup still works without storage.
              }
              setReadyToAdd(false);
            }}
            className="mt-4 text-sm text-muted hover:text-foreground"
          >
            Change setup
          </button>
          <p aria-live="polite" className="mt-4 min-h-5 text-[13px] leading-5 text-muted">
            {message}
          </p>
        </section>
      </div>
    );
  }

  return (
    <div id="holdings">
      <h2 className="mt-10 text-lg font-medium">Holdings</h2>
      <p className="mt-3 font-mono text-sm tabular-nums text-muted">
        Portfolio value {positions.totalValue == null ? "—" : formatMoney(positions.totalValue)}
        {" · "}
        Invested {positions.totalCost == null ? "—" : formatMoney(positions.totalCost)}
        {" · "}
        Gain {signedMoney(positions.totalValue != null && positions.totalCost != null ? positions.totalValue - positions.totalCost : null)}
      </p>
      <ul className="mt-4 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-card">
        {holdings.length === 0 ? (
          <li className="px-6 py-6 text-sm text-muted">No stocks in this portfolio yet.</li>
        ) : (
          holdings.map((holding, index) => {
            const position = positions.positions[index];
            return (
            <li key={holding.id} className="px-5 py-5 sm:px-6">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <Link href={`/stocks/${holding.ticker}`} className="text-lg font-medium hover:text-accent">
                    {holding.ticker}
                  </Link>
                  <p className="mt-1 text-sm text-muted">
                    {holding.name}
                    {holding.isEtf ? " · ETF" : ""}
                    {holding.sector ? ` · ${holding.sector}` : holding.isEtf ? "" : " · Sector unavailable"}
                  </p>
                  <p className="mt-3 text-sm text-muted">
                    {holding.pillars.map((pillar) => `${pillar.label} ${pillar.score ?? "—"}`).join(" · ")}
                  </p>
                  <p className="mt-3 font-mono text-xs leading-5 tabular-nums text-muted">
                    Value {money(position?.marketValue ?? null)}
                    {" · "}
                    Current {pct(position?.currentPercent ?? null)}
                    {plan === "fixed" ? ` · Target ${pct(position?.targetPercent ?? null)} · Gap ${signedPct(position?.gap ?? null)}` : ""}
                    {" · "}
                    Stored shares {holding.shares == null ? "—" : holding.shares}
                    {holding.provisionalShares != null ? ` · Provisional shares ${holding.provisionalShares} (not saved)` : ""}
                    {" · "}
                    Gain <span className={gainClass(position?.gain ?? null)}>{signedMoney(position?.gain ?? null)}</span>
                  </p>
                  {holding.shareNotice ? <p className="mt-2 text-sm text-muted">{holding.shareNotice}</p> : null}
                  {!positiveNumber(holding.shares) && position?.shares != null ? (
                    <p className="mt-2 text-sm text-muted">Value and gain use provisional shares and are not based on a stored share count.</p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <p className="font-mono text-sm tabular-nums">
                    {holding.score == null ? (
                      "Score unavailable"
                    ) : (
                      <>
                        <span className={scoreTextClass(holding.score)}>{holding.score}</span>
                        <span className="text-muted"> {holding.band}</span>
                      </>
                    )}
                  </p>
                  {editable ? (
                    <form
                      className="flex w-full flex-wrap items-center gap-2 sm:w-auto"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const allocation = Number(new FormData(event.currentTarget).get("allocation"));
                        void savePosition(holding.id, allocation);
                      }}
                    >
                      <input
                        name="allocation"
                        type="number"
                        min="0"
                        max={mode === "percent" ? "100" : undefined}
                        step="any"
                        defaultValue={mode === "dollar" ? (holding.amount ?? "") : holding.allocation}
                        aria-label={mode === "dollar" ? `${holding.ticker} dollars` : `${holding.ticker} allocation`}
                        className={`${inputClass} w-full sm:w-28`}
                      />
                      <span className="text-sm text-muted">{mode === "dollar" ? "$" : "%"}</span>
                      <button type="submit" className="text-sm text-foreground hover:text-accent">
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => void removeHolding(holding.id)}
                        className="text-sm text-muted hover:text-foreground"
                      >
                        Remove
                      </button>
                    </form>
                  ) : (
                    <p className="font-mono text-sm tabular-nums">
                      {mode === "dollar" ? money(holding.amount) : `${holding.allocation.toFixed(2)}%`}
                      {" · "}
                      {pct(position?.currentPercent ?? null)}
                    </p>
                  )}
                </div>
              </div>
            </li>
            );
          })
        )}
      </ul>

      {canEdit ? (
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          {locked ? (
            <section className="rounded-2xl border border-line bg-card p-6">
              <h3 className="text-lg font-medium">Completed portfolio</h3>
              <p className="mt-2 text-sm leading-6 text-muted">
                Stocks and allocations are locked. Reopen it as a draft to make changes.
              </p>
              <button
                type="button"
                onClick={() => void reopen()}
                disabled={pending}
                className="mt-4 inline-flex h-11 items-center rounded-full bg-accent px-5 text-sm font-medium text-ink"
              >
                Reopen as draft
              </button>
            </section>
          ) : (
            <section className="rounded-2xl border border-line bg-card p-6">
              <h3 className="text-lg font-medium">Add a stock</h3>
              <form onSubmit={addStock} className="mt-4 flex flex-col gap-3 sm:flex-row">
                <input name="ticker" placeholder="Ticker" className={`${inputClass} flex-1`} />
                <input
                  name="allocation"
                  type="number"
                  min="0"
                  max={mode === "percent" ? "100" : undefined}
                  step="any"
                  placeholder={mode === "dollar" ? "$" : "%"}
                  aria-label={mode === "dollar" ? "Dollars invested" : "Allocation percent"}
                  className={`${inputClass} w-full sm:w-28`}
                />
                <button type="submit" disabled={pending} className="h-11 rounded-full bg-accent px-5 text-sm font-medium text-ink">
                  Add
                </button>
              </form>
              <form onSubmit={rename} className="mt-4 flex flex-col gap-3 sm:flex-row">
                <input name="name" defaultValue={name} className={`${inputClass} flex-1`} />
                <button type="submit" className="h-11 rounded-full border border-line px-5 text-sm">
                  Rename
                </button>
              </form>
              <button
                type="button"
                onClick={() => void complete()}
                disabled={pending}
                className="mt-4 inline-flex h-11 items-center rounded-full bg-foreground px-5 text-sm font-medium text-background"
              >
                Mark complete
              </button>
            </section>
          )}
          <section className="rounded-2xl border border-line bg-card p-6">
            <h3 className="text-lg font-medium">Allocation</h3>
            <p className="mt-3 font-mono text-sm tabular-nums text-muted">
              {mode === "dollar" ? (
                <>
                  Dollars entered: {dollarTotal > 0 ? formatMoney(dollarTotal) : "—"}
                  <br />
                  Percentage weights are calculated from those amounts.
                </>
              ) : (
                <>
                  Total allocation: {total.toFixed(2)}%
                  <br />
                  Remaining allocation: {remaining.toFixed(2)}%
                </>
              )}
              <br />
              Status: {status === "complete" ? "Complete" : "Incomplete"}
            </p>
            <p className="mt-3 text-sm leading-6 text-muted">
              {mode === "dollar"
                ? "A portfolio stays a draft until every holding has a dollar amount and you mark it complete."
                : "A portfolio stays a draft until the allocations add up to 100% and you mark it complete."}
              {positions.valueComplete ? "" : " Market value stays blank while a price is missing."}
            </p>
          </section>
        </div>
      ) : null}
      <p aria-live="polite" className="mt-4 min-h-5 text-[13px] leading-5 text-muted">
        {message}
      </p>
      <div className="mt-10">{setup}</div>
    </div>
  );
}

export function CreatePortfolioForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const ready = name.trim().length > 0;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setMessage("Enter a portfolio name before creating it.");
      return;
    }
    const supabase = createSupabaseBrowser();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      router.push("/login");
      return;
    }
    const { data, error } = await supabase
      .from("portfolios")
      .insert({ user_id: user.id, name: trimmed, is_public: false, status: "draft" })
      .select("id")
      .single();
    if (error || !data) {
      setMessage(error?.message ?? "The portfolio could not be created.");
      return;
    }
    setName("");
    void fetch("/api/analytics", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "first_portfolio_created" }),
    });
    router.push(`/portfolios/${data.id}`);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="mt-8 max-w-xl">
      <label htmlFor="portfolio-name" className="text-sm font-medium">
        Portfolio name
      </label>
      <p id="portfolio-name-hint" className="mt-1 text-sm leading-6 text-muted">
        Enter a name before creating the portfolio.
      </p>
      <div className="mt-3 flex flex-col gap-3 sm:flex-row">
        <input
          id="portfolio-name"
          name="name"
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            if (message) setMessage("");
          }}
          required
          autoComplete="off"
          placeholder="For example, Retirement"
          aria-describedby="portfolio-name-hint"
          className={`${inputClass} flex-1`}
        />
        <button
          type="submit"
          disabled={!ready}
          className="h-11 rounded-full bg-accent px-5 text-sm font-medium text-ink disabled:cursor-not-allowed disabled:opacity-40"
        >
          Create portfolio
        </button>
      </div>
      {message ? <p className="mt-3 text-sm text-[#f0a3a8]">{message}</p> : null}
    </form>
  );
}

export function DeletePortfolioButton({ id }: { id: string }) {
  const router = useRouter();
  const [message, setMessage] = useState("");

  async function remove() {
    if (!window.confirm(deletionConfirmation("Delete this portfolio and its stocks?"))) return;
    const supabase = createSupabaseBrowser();
    setMessage("");
    const outcome = await performDeletion(
      "portfolio",
      () => supabase.from("portfolios").delete().eq("id", id).select("id"),
      id,
    );
    if (outcome.status !== "deleted") {
      setMessage(outcome.message);
      return;
    }
    router.push("/portfolios");
    router.refresh();
  }

  return (
    <div className="mt-6">
      <button type="button" onClick={remove} className="text-sm text-muted hover:text-foreground">
        Delete portfolio
      </button>
      <DeletionNotice message={message} className="mt-2 text-[13px] text-[#f0a3a8]" />
    </div>
  );
}

function PortfolioSetup({
  mode,
  plan,
  editable,
  onMode,
  onStrategy,
  bare = false,
}: {
  mode: InputMode;
  plan: AllocationStrategy;
  editable: boolean;
  onMode: (mode: InputMode) => void;
  onStrategy: (strategy: AllocationStrategy) => void;
  bare?: boolean;
}) {
  return (
    <section className={bare ? "" : "rounded-2xl border border-line bg-card p-6"}>
      {bare ? null : <h2 className="text-lg font-medium">Portfolio setup</h2>}
      <div className={bare ? "grid gap-4 lg:grid-cols-2" : "mt-4 grid gap-4 lg:grid-cols-2"}>
        <div>
          <p className="text-[11px] tracking-[0.16em] text-muted uppercase">Input</p>
          <div className="mt-2 grid gap-2">
            <Choice
              pressed={mode === "percent"}
              disabled={!editable}
              title="Percentage"
              body="Enter each stock's weight. The weights should add up to 100%."
              onClick={() => onMode("percent")}
            />
            <Choice
              pressed={mode === "dollar"}
              disabled={!editable}
              title="Dollars"
              body="Enter the amount invested in each stock. Its percentage is that amount divided by the total."
              onClick={() => onMode("dollar")}
            />
          </div>
        </div>
        <div>
          <p className="text-[11px] tracking-[0.16em] text-muted uppercase">Strategy</p>
          <div className="mt-2 grid gap-2">
            <Choice
              pressed={plan === "fixed"}
              disabled={!editable}
              title="Fixed target"
              body="The weights you enter stay the target. Prices change the current weight. The gap is current minus target. Nothing is traded."
              onClick={() => onStrategy("fixed")}
            />
            <Choice
              pressed={plan === "market"}
              disabled={!editable}
              title="Market-driven"
              body="The share count stays put. A new price updates the market value and the current percentage. There is no target to restore."
              onClick={() => onStrategy("market")}
            />
          </div>
        </div>
      </div>
      <p className="mt-3 text-sm leading-6 text-muted">
        {mode === "percent"
          ? "Each holding is a percentage of the portfolio. Dollars are not required."
          : "Dollar amounts are the invested cost. Percentages are recalculated from the total."}
      </p>
    </section>
  );
}

function Choice({
  pressed,
  disabled,
  title,
  body,
  onClick,
}: {
  pressed: boolean;
  disabled: boolean;
  title: string;
  body: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={`rounded-2xl border px-4 py-3 text-left ${pressed ? "border-accent bg-accent/10" : "border-line"} disabled:opacity-60`}
    >
      <span className="block text-sm font-medium">{title}</span>
      <span className="mt-1 block text-xs leading-5 text-muted">{body}</span>
    </button>
  );
}

function money(value: number | null) {
  return value == null ? "—" : formatMoney(value);
}

function pct(value: number | null) {
  return value == null ? "—" : `${value.toFixed(2)}%`;
}

function signedPct(value: number | null) {
  if (value == null) return "—";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function signedMoney(value: number | null) {
  if (value == null) return "—";
  const formatted = formatMoney(Math.abs(value));
  if (value > 0) return `+${formatted}`;
  if (value < 0) return `-${formatted}`;
  return formatted;
}

function gainClass(value: number | null) {
  if (value == null || value === 0) return "text-muted";
  return value > 0 ? "text-accent-2" : "text-[#c47b3a]";
}
