import { useMemo } from 'react';
import { type BudgetCycle, type Transaction } from '../db/schema';
import {
  computeSyncBudgetDeduction,
  daysBetweenInclusive,
  getLocalDateString,
  getTransactionTags,
  offsetIsoDate,
  roundCurrency,
} from '../logic/allowance';

interface StatsViewProps {
  cycle: BudgetCycle;
  transactions: Transaction[];
  lockedAllowance: number;
  today?: string;
}

function formatCompactBarAmount(amount: number): string {
  const rounded = roundCurrency(amount);
  if (rounded <= 0) return '';
  if (rounded >= 1_000_000) {
    return `฿${(Math.round((rounded / 1_000_000) * 10) / 10).toLocaleString()}M`;
  }
  if (rounded >= 10_000) {
    return `฿${(Math.round((rounded / 1_000) * 10) / 10).toLocaleString()}k`;
  }
  return `฿${rounded.toLocaleString()}`;
}

export function StatsView({
  cycle,
  transactions,
  lockedAllowance,
  today = getLocalDateString(),
}: StatsViewProps) {
  const stats = useMemo(() => {
    const baseBudget =
      cycle.totalBudget ??
      roundCurrency(cycle.initialOnHand + cycle.initialBank);
    const extraBudgetIncome = roundCurrency(
      transactions
        .filter((t) => t.type === 'income' && t.affectsBudget)
        .reduce((sum, t) => sum + t.amount, 0)
    );
    const effectiveBudgetCap = roundCurrency(baseBudget + extraBudgetIncome);
    const safeCapForPct = Math.max(effectiveBudgetCap, 1);

    const totalDays = daysBetweenInclusive(cycle.startDate, cycle.endDate);
    const daysElapsed = Math.min(
      totalDays,
      daysBetweenInclusive(cycle.startDate, today)
    );

    const spendTxs = transactions.filter(
      (t) => t.type === 'spend' && t.affectsBudget !== false
    );
    const budgetSyncDeductions = computeSyncBudgetDeduction(transactions);

    const loggedSpent = roundCurrency(
      spendTxs.reduce((sum, t) => sum + t.amount, 0)
    );
    const totalBudgetUsed = roundCurrency(loggedSpent + budgetSyncDeductions);

    const avgDailySpend =
      daysElapsed > 0 ? Math.round(totalBudgetUsed / daysElapsed) : 0;

    const rawBudgetUsedPct =
      effectiveBudgetCap > 0
        ? Math.round((totalBudgetUsed / safeCapForPct) * 100)
        : totalBudgetUsed > 0
          ? 100
          : 0;
    const budgetBarWidthPct = Math.min(100, Math.max(0, rawBudgetUsedPct));
    const isOverBudget = totalBudgetUsed > effectiveBudgetCap;
    const timeElapsedPct = Math.min(
      100,
      Math.round((daysElapsed / totalDays) * 100)
    );

    const byTag: Record<string, number> = {};
    let cashSpent = 0;
    let bankSpent = 0;
    let hasMultiTagSpends = false;

    for (const tx of spendTxs) {
      const txTags = getTransactionTags(tx);
      if (txTags.length > 1) hasMultiTagSpends = true;
      if (txTags.length === 0) {
        byTag['Untagged'] = roundCurrency((byTag['Untagged'] || 0) + tx.amount);
      } else {
        for (const label of txTags) {
          byTag[label] = roundCurrency((byTag[label] || 0) + tx.amount);
        }
      }
      if (tx.account === 'on_hand') {
        cashSpent = roundCurrency(cashSpent + tx.amount);
      } else {
        bankSpent = roundCurrency(bankSpent + tx.amount);
      }
    }

    if (budgetSyncDeductions > 0) {
      byTag['Unlogged Sync'] = budgetSyncDeductions;
    }

    const sortedTags = Object.entries(byTag).sort((a, b) => b[1] - a[1]);

    const last7Days = Array.from({ length: 7 }, (_, i) => {
      const date = offsetIsoDate(today, i - 6);
      const dayTotal = roundCurrency(
        spendTxs
          .filter((t) => t.effectiveDate === date)
          .reduce((sum, t) => sum + t.amount, 0)
      );
      const [, m, d] = date.split('-');
      return {
        date,
        label: date === today ? 'Today' : `${d}/${m}`,
        amount: dayTotal,
      };
    });

    const maxDaySpend = Math.max(
      lockedAllowance,
      ...last7Days.map((d) => d.amount),
      1
    );

    return {
      totalBudgetUsed,
      effectiveBudgetCap,
      avgDailySpend,
      rawBudgetUsedPct,
      budgetBarWidthPct,
      isOverBudget,
      timeElapsedPct,
      daysElapsed,
      totalDays,
      sortedTags,
      hasMultiTagSpends,
      cashSpent,
      bankSpent,
      last7Days,
      maxDaySpend,
    };
  }, [cycle, transactions, lockedAllowance, today]);

  const isOnTrack =
    !stats.isOverBudget && stats.rawBudgetUsedPct <= stats.timeElapsedPct;
  const pacingLabel = stats.isOverBudget
    ? 'Over Budget'
    : isOnTrack
      ? 'On Track'
      : 'Ahead of Pace';
  const pacingBadgeClass = stats.isOverBudget
    ? 'bg-rose-500/15 text-rose-300'
    : isOnTrack
      ? 'bg-emerald-500/15 text-emerald-300'
      : 'bg-amber-500/15 text-amber-300';
  const pacingBarClass = stats.isOverBudget
    ? 'bg-rose-500'
    : isOnTrack
      ? 'bg-emerald-500'
      : 'bg-amber-400';
  const limitLinePct =
    lockedAllowance > 0 && lockedAllowance <= stats.maxDaySpend
      ? Math.round((lockedAllowance / stats.maxDaySpend) * 100)
      : null;

  return (
    <div className="space-y-5">
      {/* 1. Pacing Overview */}
      <section className="rounded-2xl bg-slate-900 border border-slate-800 p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xs uppercase tracking-wider text-slate-400">
            Budget Pacing
          </h2>
          <span
            className={`text-xs font-semibold px-2.5 py-0.5 rounded-full ${pacingBadgeClass}`}
          >
            {pacingLabel}
          </span>
        </div>

        <div className="space-y-3">
          <div>
            <div className="flex justify-between text-xs mb-1">
              <span className="text-slate-300">Budget Used</span>
              <span className="tabular-nums font-medium">
                ฿{stats.totalBudgetUsed.toLocaleString()} / ฿
                {stats.effectiveBudgetCap.toLocaleString()} (
                {stats.rawBudgetUsedPct}%)
              </span>
            </div>
            <div className="h-2.5 rounded-full bg-slate-950 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-500 ease-out ${pacingBarClass}`}
                style={{ width: `${stats.budgetBarWidthPct}%` }}
              />
            </div>
          </div>

          <div>
            <div className="flex justify-between text-xs mb-1">
              <span className="text-slate-400">Days Passed</span>
              <span className="tabular-nums text-slate-400">
                Day {stats.daysElapsed} of {stats.totalDays} (
                {stats.timeElapsedPct}%)
              </span>
            </div>
            <div className="h-2.5 rounded-full bg-slate-950 overflow-hidden">
              <div
                className="h-full rounded-full bg-slate-600 transition-all duration-500 ease-out"
                style={{ width: `${stats.timeElapsedPct}%` }}
              />
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 pt-2 border-t border-slate-800/80">
          <div>
            <p className="text-[11px] text-slate-400">AVG DAILY SPEND</p>
            <p className="text-lg font-bold tabular-nums mt-0.5">
              ฿{stats.avgDailySpend.toLocaleString()}
            </p>
          </div>
          <div>
            <p className="text-[11px] text-slate-400">TODAY&apos;S ALLOWANCE</p>
            <p className="text-lg font-bold tabular-nums text-emerald-400 mt-0.5">
              ฿{lockedAllowance.toLocaleString()}
            </p>
          </div>
        </div>
      </section>

      {/* 2. Last 7 Days Bar Chart */}
      <section className="rounded-2xl bg-slate-900 border border-slate-800 p-5">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-xs uppercase tracking-wider text-slate-400">
            Last 7 Days
          </h2>
          <span className="text-[11px] text-slate-500">
            Limit: ฿{lockedAllowance.toLocaleString()}/day
          </span>
        </div>

        <div className="relative h-36 flex items-end justify-between gap-2 pt-4">
          {limitLinePct !== null && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-9 bottom-6"
            >
              <div
                className="absolute inset-x-0 border-t border-dashed border-emerald-400/35"
                style={{ bottom: `${limitLinePct}%` }}
              />
            </div>
          )}
          {stats.last7Days.map((day, idx) => {
            const heightPct = Math.round(
              (day.amount / stats.maxDaySpend) * 100
            );
            const overLimit = day.amount > lockedAllowance;

            return (
              <div
                key={day.date}
                className="relative z-10 flex-1 min-w-0 flex flex-col items-center gap-1.5 h-full justify-end"
              >
                <span
                  title={
                    day.amount > 0 ? `฿${day.amount.toLocaleString()}` : ''
                  }
                  className="text-[10px] tabular-nums text-slate-400 max-w-full truncate"
                >
                  {formatCompactBarAmount(day.amount)}
                </span>
                <div className="w-full flex-1 flex items-end bg-slate-950/60 rounded-lg overflow-hidden p-0.5">
                  <div
                    className={`animate-bar-grow w-full rounded-md transition-all duration-500 ease-out ${
                      overLimit ? 'bg-rose-400' : 'bg-emerald-500'
                    }`}
                    style={{
                      height: `${Math.max(heightPct, day.amount > 0 ? 6 : 0)}%`,
                      animationDelay: `${idx * 35}ms`,
                    }}
                  />
                </div>
                <span
                  className={`text-[10px] truncate max-w-full ${
                    day.date === today
                      ? 'text-emerald-400 font-semibold'
                      : 'text-slate-500'
                  }`}
                >
                  {day.label}
                </span>
              </div>
            );
          })}
        </div>
      </section>

      {/* 3. Spending by Category */}
      <section className="rounded-2xl bg-slate-900 border border-slate-800 p-5 space-y-3">
        <div>
          <h2 className="text-xs uppercase tracking-wider text-slate-400">
            By Category
          </h2>
          {stats.hasMultiTagSpends && (
            <p className="text-[11px] text-slate-500 mt-1">
              Entries with multiple tags count toward each tag.
            </p>
          )}
        </div>

        {stats.sortedTags.length === 0 ? (
          <p className="text-xs text-slate-500 py-2">No expenses logged yet.</p>
        ) : (
          <div className="space-y-3">
            {stats.sortedTags.map(([label, amount]) => {
              const pct =
                stats.totalBudgetUsed > 0
                  ? Math.min(100, Math.round((amount / stats.totalBudgetUsed) * 100))
                  : 0;
              return (
                <div key={label}>
                  <div className="flex justify-between gap-2 text-xs mb-1">
                    <span className="font-medium text-slate-200 truncate">
                      {label}
                    </span>
                    <span className="tabular-nums text-slate-400 shrink-0">
                      ฿{amount.toLocaleString()} ({pct}%)
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-slate-950 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-emerald-500/80"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 4. Payment Split */}
      <section className="rounded-2xl bg-slate-900 border border-slate-800 p-5 space-y-3">
        <h2 className="text-xs uppercase tracking-wider text-slate-400">
          Payment Split
        </h2>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div className="min-w-0 rounded-xl bg-slate-950 p-3">
            <p className="text-xs text-slate-400">On-Hand Cash</p>
            <p className="text-base font-bold tabular-nums mt-0.5 truncate">
              ฿{stats.cashSpent.toLocaleString()}
            </p>
          </div>
          <div className="min-w-0 rounded-xl bg-slate-950 p-3">
            <p className="text-xs text-slate-400">Bank Account</p>
            <p className="text-base font-bold tabular-nums mt-0.5 truncate">
              ฿{stats.bankSpent.toLocaleString()}
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
