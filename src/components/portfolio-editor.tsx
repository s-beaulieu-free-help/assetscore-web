"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useEffect, useState } from "react";
import {
  percentWeights,
  portfolioPositions,
  roundMoney,
  sharesForCost,
  type AllocationStrategy,
  type InputMode,
} from "@/lib/portfolio-allocation";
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
  price: number | null;
  name: string;
  score: number | null;
  band: string | null;
  pillars: { label: string; score: number | null }[];
  sector: string | null;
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
  const positions = portfolioPositions(holdings, { mode: inputMode, strategy, baseValue });
  const dollarTotal = holdings.reduce((sum, holding) => sum + (holding.amount ?? 0), 0);

  async function run(task: () => PromiseLike<{ error: { message: string } | null }>, success: string) {
    setPending(true);
    setMessage("");
    const result = await task();
    setPending(false);
    if (result.error) {
      setMessage(result.error.message);
      return;
    }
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

  async function saveSetup(next: { inputMode?: InputMode; strategy?: AllocationStrategy }) {
    const supabase = createSupabaseBrowser();
    await run(
      () =>
        supabase
          .from("portfolios")
          .update({
            input_mode: next.inputMode ?? inputMode,
            allocation_strategy: next.strategy ?? strategy,
          })
          .eq("id", id),
      "Portfolio setup saved.",
    );
  }

  async function saveBaseValue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = Number(new FormData(event.currentTarget).get("baseValue"));
    if (!Number.isFinite(value) || value <= 0) {
      setMessage("Enter a portfolio value greater than zero.");
      return;
    }
    const supabase = createSupabaseBrowser();
    await run(async () => {
      const saved = await supabase.from("portfolios").update({ base_value: value }).eq("id", id);
      if (saved.error || inputMode !== "percent") return saved;
      for (const holding of holdings) {
        const amount = roundMoney((value * holding.allocation) / 100);
        if (!(amount > 0)) continue;
        const shares = holding.price ? sharesForCost(amount, holding.price) : null;
        const updated = await supabase.from("portfolio_stocks").update({ amount, shares }).eq("id", holding.id);
        if (updated.error) return updated;
      }
      return saved;
    }, "Portfolio value saved. Share counts now follow that value.");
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
    if (!Number.isFinite(entered) || entered <= 0 || (inputMode === "percent" && entered > 100)) {
      setMessage(inputMode === "percent" ? "Allocation must be greater than 0 and no more than 100%." : "Enter a dollar amount greater than zero.");
      return;
    }
    const supabase = createSupabaseBrowser();
    await run(async () => {
      const amount = inputMode === "dollar" ? roundMoney(entered) : baseValue ? roundMoney((baseValue * entered) / 100) : null;
      const priorAmounts = holdings.map((holding) => holding.amount);
      const weights =
        inputMode === "dollar" && amount && priorAmounts.every((value) => value != null && value > 0)
          ? percentWeights([...(priorAmounts as number[]), amount])
          : null;
      const allocation = inputMode === "percent" ? entered : (weights?.[weights.length - 1] ?? 100);
      let result = await supabase.from("portfolio_stocks").insert({
        portfolio_id: id,
        ticker,
        allocation,
        amount,
        shares: null,
      });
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
    if (!Number.isFinite(entered) || entered <= 0 || (inputMode === "percent" && entered > 100)) {
      setMessage(inputMode === "percent" ? "Allocation must be greater than 0 and no more than 100%." : "Enter a dollar amount greater than zero.");
      return;
    }
    const supabase = createSupabaseBrowser();
    if (inputMode === "percent") {
      const amount = strategy === "market" && baseValue ? roundMoney((baseValue * entered) / 100) : holding.amount;
      const shares = strategy === "market" && amount && holding.price ? sharesForCost(amount, holding.price) : holding.shares;
      await run(
        () => supabase.from("portfolio_stocks").update({ allocation: entered, amount, shares }).eq("id", holdingId),
        "Allocation saved.",
      );
      return;
    }
    const amount = roundMoney(entered);
    const shares = holding.price ? sharesForCost(amount, holding.price) : null;
    await run(async () => {
      const saved = await supabase.from("portfolio_stocks").update({ amount, shares }).eq("id", holdingId);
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
    if (!window.confirm("Remove this stock from the portfolio?")) return;
    const supabase = createSupabaseBrowser();
    await run(() => supabase.from("portfolio_stocks").delete().eq("id", holdingId), "Stock removed.");
  }

  async function complete() {
    if (inputMode === "dollar") {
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
      if (inputMode === "dollar") {
        const weights = percentWeights(holdings.map((holding) => holding.amount as number));
        if (weights) {
          for (let index = 0; index < holdings.length; index += 1) {
            const updated = await supabase.from("portfolio_stocks").update({ allocation: weights[index] }).eq("id", holdings[index].id);
            if (updated.error) return updated;
          }
        }
      }
      return supabase.rpc("complete_portfolio", { p_portfolio_id: id });
    }, "Portfolio marked complete.");
  }

  async function reopen() {
    const supabase = createSupabaseBrowser();
    await run(() => supabase.from("portfolios").update({ status: "draft" }).eq("id", id), "Portfolio reopened as a draft.");
  }

  const setup = (
    <PortfolioSetup
      inputMode={inputMode}
      strategy={strategy}
      baseValue={baseValue}
      editable={editable}
      pending={pending}
      onMode={(next) => void saveSetup({ inputMode: next })}
      onStrategy={(next) => void saveSetup({ strategy: next })}
      onBaseValue={saveBaseValue}
    />
  );

  function confirmSetup() {
    try {
      sessionStorage.setItem(`portfolio-setup:${id}`, "1");
    } catch {
      // The choice is already saved. Continuing still opens the stock form.
    }
    setReadyToAdd(true);
  }

  if (canEdit && !locked && holdings.length === 0 && !readyToAdd) {
    return (
      <div className="mt-8 flex w-full justify-center">
        <section className="w-full max-w-3xl rounded-3xl border border-accent/70 bg-card p-8 text-left shadow-[0_0_0_1px_rgba(215,242,92,0.14)]">
          <p className="text-center font-mono text-[11px] tracking-[0.2em] text-accent uppercase">Next step</p>
          <h2 className="mt-3 text-center text-3xl font-medium tracking-[-0.04em]">Set up this portfolio</h2>
          <p className="mx-auto mt-3 max-w-xl text-center text-sm leading-6 text-muted">
            Choose how amounts are entered, and whether the weights stay targets or follow the market. Then add the first stock.
          </p>
          <div className="mt-6">
            <PortfolioSetup
              inputMode={inputMode}
              strategy={strategy}
              baseValue={baseValue}
              editable={editable}
              pending={pending}
              bare
              onMode={(next) => void saveSetup({ inputMode: next })}
              onStrategy={(next) => void saveSetup({ strategy: next })}
              onBaseValue={saveBaseValue}
            />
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

  if (canEdit && !locked && holdings.length === 0) {
    return (
      <div className="mt-8 flex w-full flex-col items-center">
        <section className="w-full max-w-lg rounded-3xl border border-accent/70 bg-card p-8 text-center shadow-[0_0_0_1px_rgba(215,242,92,0.14)]">
          <p className="font-mono text-[11px] tracking-[0.2em] text-accent uppercase">Next step</p>
          <h2 className="mt-3 text-3xl font-medium tracking-[-0.04em]">Add a stock</h2>
          <p className="mt-3 text-sm leading-6 text-muted">
            {inputMode === "dollar"
              ? "Enter a US ticker and the dollars invested in it."
              : "Enter a US ticker and the share of this portfolio it represents."}
          </p>
          <form onSubmit={addStock} className="mx-auto mt-6 flex max-w-sm flex-col gap-3">
            <input name="ticker" autoFocus placeholder="Ticker, such as AAPL" aria-label="Ticker" className={`${inputClass} text-center`} />
            <input
              name="allocation"
              type="number"
              min="0"
              max={inputMode === "percent" ? "100" : undefined}
              step="any"
              placeholder={inputMode === "dollar" ? "Dollars invested" : "Allocation %"}
              aria-label={inputMode === "dollar" ? "Dollars invested" : "Allocation percent"}
              className={`${inputClass} text-center`}
            />
            <button type="submit" disabled={pending} className="h-12 rounded-full bg-accent px-5 text-sm font-medium text-ink">
              Add stock
            </button>
          </form>
          <p className="mt-4 text-sm text-muted">
            {inputMode === "dollar" ? "Percentages are calculated from the dollar amounts." : `Remaining allocation: ${remaining.toFixed(2)}%`}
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
                    {strategy === "fixed" ? ` · Target ${pct(position?.targetPercent ?? null)} · Gap ${signedPct(position?.gap ?? null)}` : ` · Shares ${position?.shares == null ? "—" : position.shares.toFixed(4)}`}
                    {" · "}
                    Gain <span className={gainClass(position?.gain ?? null)}>{signedMoney(position?.gain ?? null)}</span>
                  </p>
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
                      className="flex items-center gap-2"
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
                        max={inputMode === "percent" ? "100" : undefined}
                        step="any"
                        defaultValue={inputMode === "dollar" ? (holding.amount ?? "") : holding.allocation}
                        aria-label={inputMode === "dollar" ? `${holding.ticker} dollars` : `${holding.ticker} allocation`}
                        className={`${inputClass} w-28`}
                      />
                      <span className="text-sm text-muted">{inputMode === "dollar" ? "$" : "%"}</span>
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
                      {inputMode === "dollar" ? money(holding.amount) : `${holding.allocation.toFixed(2)}%`}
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
                  max={inputMode === "percent" ? "100" : undefined}
                  step="any"
                  placeholder={inputMode === "dollar" ? "$" : "%"}
                  aria-label={inputMode === "dollar" ? "Dollars invested" : "Allocation percent"}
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
              {inputMode === "dollar" ? (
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
              {inputMode === "dollar"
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
  const [message, setMessage] = useState("");

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get("name") ?? "").trim();
    if (!name) return;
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
      .insert({ user_id: user.id, name, is_public: false, status: "draft" })
      .select("id")
      .single();
    if (error || !data) {
      setMessage(error?.message ?? "The portfolio could not be created.");
      return;
    }
    form.reset();
    void fetch("/api/analytics", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "first_portfolio_created" }),
    });
    router.push(`/portfolios/${data.id}`);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="mt-8 flex flex-col gap-3 sm:flex-row">
      <input name="name" placeholder="Portfolio name" className={`${inputClass} flex-1`} />
      <button type="submit" className="h-11 rounded-full bg-accent px-5 text-sm font-medium text-ink">
        Create portfolio
      </button>
      {message ? <p className="text-sm text-[#f0a3a8]">{message}</p> : null}
    </form>
  );
}

export function DeletePortfolioButton({ id }: { id: string }) {
  const router = useRouter();
  const [message, setMessage] = useState("");

  async function remove() {
    if (!window.confirm("Delete this portfolio and its stocks?")) return;
    const supabase = createSupabaseBrowser();
    const { error } = await supabase.from("portfolios").delete().eq("id", id);
    if (error) {
      setMessage(error.message);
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
      {message ? <p className="mt-2 text-[13px] text-[#f0a3a8]">{message}</p> : null}
    </div>
  );
}

function PortfolioSetup({
  inputMode,
  strategy,
  baseValue,
  editable,
  pending,
  onMode,
  onStrategy,
  onBaseValue,
  bare = false,
}: {
  inputMode: InputMode;
  strategy: AllocationStrategy;
  baseValue: number | null;
  editable: boolean;
  pending: boolean;
  onMode: (mode: InputMode) => void;
  onStrategy: (strategy: AllocationStrategy) => void;
  onBaseValue: (event: FormEvent<HTMLFormElement>) => void;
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
              pressed={inputMode === "percent"}
              disabled={!editable || pending}
              title="Percentage"
              body="Enter each stock's weight. The weights should add up to 100%."
              onClick={() => onMode("percent")}
            />
            <Choice
              pressed={inputMode === "dollar"}
              disabled={!editable || pending}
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
              pressed={strategy === "fixed"}
              disabled={!editable || pending}
              title="Fixed target"
              body="The weights you enter stay the target. Prices change the current weight. The gap is current minus target. Nothing is traded."
              onClick={() => onStrategy("fixed")}
            />
            <Choice
              pressed={strategy === "market"}
              disabled={!editable || pending}
              title="Market-driven"
              body="The share count stays put. A new price updates the market value and the current percentage. There is no target to restore."
              onClick={() => onStrategy("market")}
            />
          </div>
        </div>
      </div>
      {inputMode === "percent" ? (
        <form onSubmit={onBaseValue} className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="block flex-1 text-sm text-muted">
            Portfolio value in dollars
            <input
              name="baseValue"
              type="number"
              min="0.01"
              step="0.01"
              defaultValue={baseValue ?? ""}
              disabled={!editable}
              aria-label="Portfolio value in dollars"
              className={`${inputClass} mt-2 w-full`}
            />
          </label>
          {editable ? (
            <button type="submit" disabled={pending} className="h-11 rounded-full border border-line px-5 text-sm">
              Save value
            </button>
          ) : null}
        </form>
      ) : null}
      <p className="mt-3 text-sm leading-6 text-muted">
        {inputMode === "percent"
          ? "The portfolio value turns percentage weights into dollars and share counts. Saving a new value replaces those amounts. It does not place a trade."
          : "Dollar amounts are the invested cost. Percentages are recalculated from the total, and both are shown for every holding."}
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
