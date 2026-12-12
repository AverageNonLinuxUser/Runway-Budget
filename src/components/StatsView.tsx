import { useMemo } from 'react';
import { type BudgetCycle, type Transaction } from '../db/schema';
import {
  daysBetweenInclusive,
  getLocalDateString,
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
    const budgetSyncDeductions = roundCurrency(
      transactions
        .filter(
          (t) =>
            t.type === 'sync_adjustment' && t.affectsBudget && t.amount < 0
        )
        .reduce((sum, t) => sum + Math.abs(t.amount), 0)
    );

    const loggedSpent = roundCurrency(
      spendTxs.reduce((sum, t) => sum + t.amount, 0)
    );
    const totalBudgetUsed = roundCurrency(loggedSpent + budgetSyncDeductions);

    const avgDailySpend =
      daysElapsed > 0 ? Math.round(totalBudgetUsed / daysElapsed) : 0;

    const budgetUsedPct = Math.min(
      100,
      effectiveBudgetCap > 0
        ? Math.round((totalBudgetUsed / safeCapForPct) * 100)
        : totalBudgetUsed > 0
          ? 100
          : 0
    );
    const timeElapsedPct = Math.min(
      100,
      Math.round((daysElapsed / totalDays) * 100)
    );

    const byTag: Record<string, number> = {};
    let cashSpent = 0;
    let bankSpent = 0;

    for (const tx of spendTxs) {
      const label = tx.tag || 'Untagged';
      byTag[label] = roundCurrency((byTag[label] || 0) + tx.amount);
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
      budgetUsedPct,
      timeElapsedPct,
      daysElapsed,
      totalDays,
      sortedTags,
      cashSpent,
      bankSpent,
      last7Days,
      maxDaySpend,
    };
  }, [cycle, transactions, lockedAllowance, today]);

  const isOnTrack = stats.budgetUsedPct <= stats.timeElapsedPct;

  return (
    <div className="space-y-5">
      {/* 1. Pacing Overview */}
      <section className="rounded-2xl bg-slate-900 border border-slate-800 p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xs uppercase tracking-wider text-slate-400">
            Budget Pacing
          </h2>
          <span
            className={`text-xs font-semibold px-2.5 py-0.5 rounded-full ${
              isOnTrack
                ? 'bg-emerald-500/15 text-emerald-300'
                : 'bg-amber-500/15 text-amber-300'
            }`}
          >
            {isOnTrack ? 'On Track' : 'Ahead of Pace'}
          </span>
        </div>

        <div className="space-y-3">
          <div>
            <div className="flex justify-between text-xs mb-1">
              <span className="text-slate-300">Budget Used</span>
              <span className="tabular-nums font-medium">
                ฿{stats.totalBudgetUsed.toLocaleString()} / ฿
                {stats.effectiveBudgetCap.toLocaleString()} (
                {stats.budgetUsedPct}%)
              </span>
            </div>
            <div className="h-2.5 rounded-full bg-slate-950 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${
                  isOnTrack ? 'bg-emerald-500' : 'bg-amber-400'
                }`}
                style={{ width: `${stats.budgetUsedPct}%` }}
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
                className="h-full rounded-full bg-slate-600 transition-all"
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

        <div className="h-36 flex items-end justify-between gap-2 pt-4">
          {stats.last7Days.map((day) => {
            const heightPct = Math.round(
              (day.amount / stats.maxDaySpend) * 100
            );
            const overLimit = day.amount > lockedAllowance;

            return (
              <div
                key={day.date}
                className="flex-1 min-w-0 flex flex-col items-center gap-1.5 h-full justify-end"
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
                    className={`w-full rounded-md transition-all ${
                      overLimit ? 'bg-rose-400' : 'bg-emerald-500'
                    }`}
                    style={{
                      height: `${Math.max(heightPct, day.amount > 0 ? 6 : 0)}%`,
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
        <h2 className="text-xs uppercase tracking-wider text-slate-400">
          By Category
        </h2>

        {stats.sortedTags.length === 0 ? (
          <p className="text-xs text-slate-500 py-2">No expenses logged yet.</p>
        ) : (
          <div className="space-y-3">
            {stats.sortedTags.map(([label, amount]) => {
              const pct =
                stats.totalBudgetUsed > 0
                  ? Math.round((amount / stats.totalBudgetUsed) * 100)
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
