import { useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Pencil } from 'lucide-react';
import { type BudgetCycle, type Transaction } from '../db/schema';
import {
  computeBalances,
  daysBetweenInclusive,
  offsetIsoDate,
  roundCurrency,
} from '../logic/allowance';

const PAGE_SIZE = 20;

interface CockpitViewProps {
  cycle: BudgetCycle;
  transactions: Transaction[];
  balances: ReturnType<typeof computeBalances>;
  lockedAllowance: number;
  today: string;
  onOpenSync: () => void;
  onEditTransaction: (tx: Transaction) => void;
}

export function CockpitView({
  cycle,
  transactions,
  balances,
  lockedAllowance,
  today,
  onOpenSync,
  onEditTransaction,
}: CockpitViewProps) {
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const lastTapRef = useRef<{ id: string; time: number } | null>(null);

  const yesterday = offsetIsoDate(today, -1);
  const twoDaysAgo = offsetIsoDate(today, -2);

  const spentToday = roundCurrency(
    transactions
      .filter(
        (t) =>
          t.type === 'spend' &&
          t.effectiveDate === today &&
          t.affectsBudget !== false
      )
      .reduce((sum, t) => sum + t.amount, 0)
  );
  const leftToday = roundCurrency(lockedAllowance - spentToday);
  const remainingDays = daysBetweenInclusive(today, cycle.endDate);
  const isPastDeadline = today > cycle.endDate;

  const paceColor =
    leftToday < 0
      ? 'text-rose-400'
      : spentToday >= lockedAllowance * 0.8 && lockedAllowance > 0
        ? 'text-amber-400'
        : 'text-emerald-400';

  const leftTodayText = `฿${leftToday.toLocaleString()}`;
  const heroSizeClass =
    leftTodayText.length > 11
      ? 'text-3xl sm:text-5xl md:text-6xl'
      : leftTodayText.length > 8
        ? 'text-4xl sm:text-5xl md:text-6xl'
        : 'text-5xl md:text-6xl';

  const formatDateBadge = (iso: string) => {
    if (iso === today) return 'Today';
    if (iso === yesterday) return 'Yesterday';
    if (iso === twoDaysAgo) return '2 days ago';
    const [, m, d] = iso.split('-');
    return `${d}/${m}`;
  };

  const handleTransactionTap = (
    e: React.MouseEvent<HTMLButtonElement>,
    tx: Transaction
  ) => {
    // Keyboard activation (Enter / Space) fires click with detail === 0
    if (e.detail === 0) {
      lastTapRef.current = null;
      onEditTransaction(tx);
      return;
    }
    const now = e.timeStamp;
    if (
      lastTapRef.current &&
      lastTapRef.current.id === tx.id &&
      now - lastTapRef.current.time < 380
    ) {
      lastTapRef.current = null;
      onEditTransaction(tx);
    } else {
      lastTapRef.current = { id: tx.id, time: now };
    }
  };

  const visibleTransactions = transactions.slice(0, visibleCount);
  const remainingCount = transactions.length - visibleTransactions.length;

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-start">
      {/* Left Column: Hero Card + Account Cards */}
      <div className="space-y-5">
        <section className="rounded-2xl bg-slate-900 border border-slate-800 p-6 md:p-8 text-center overflow-hidden">
          <p className="text-xs uppercase tracking-wider text-slate-400">
            Left Today
          </p>
          <p
            className={`${heroSizeClass} font-bold tabular-nums mt-1 break-all ${paceColor}`}
          >
            {leftTodayText}
          </p>
          <p className="text-sm text-slate-400 mt-2">
            Morning limit: ฿{lockedAllowance.toLocaleString()} •{' '}
            {isPastDeadline
              ? 'Cycle ended'
              : `${remainingDays} ${remainingDays === 1 ? 'day' : 'days'} left`}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            Budget left: ฿
            {Math.max(0, balances.remainingBudget).toLocaleString()} of ฿
            {balances.effectiveBudgetCap.toLocaleString()}
            {balances.bufferReserve > 0
              ? ` (฿${balances.bufferReserve.toLocaleString()} buffer)`
              : ''}
          </p>
        </section>

        <section className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={onOpenSync}
            className="min-w-0 rounded-2xl bg-slate-900 border border-slate-800 p-4 md:p-5 text-left active:scale-[0.98] hover:border-slate-700 transition"
          >
            <p className="text-xs text-slate-400">ON-HAND CASH</p>
            <p className="text-xl md:text-2xl font-semibold tabular-nums mt-1 truncate">
              ฿{balances.onHand.toLocaleString()}
            </p>
          </button>
          <button
            type="button"
            onClick={onOpenSync}
            className="min-w-0 rounded-2xl bg-slate-900 border border-slate-800 p-4 md:p-5 text-left active:scale-[0.98] hover:border-slate-700 transition"
          >
            <p className="text-xs text-slate-400">BANK ACCOUNT</p>
            <p className="text-xl md:text-2xl font-semibold tabular-nums mt-1 truncate">
              ฿{balances.bank.toLocaleString()}
            </p>
          </button>
        </section>
      </div>

      {/* Right Column: Recent Activity */}
      <section>
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-xs uppercase tracking-wider text-slate-500">
            Recent Activity
            {transactions.length > PAGE_SIZE
              ? ` (${visibleTransactions.length} of ${transactions.length})`
              : ''}
          </h2>
          <span className="text-[11px] text-slate-500">
            Double-tap or click edit
          </span>
        </div>
        {transactions.length === 0 ? (
          <div className="rounded-2xl bg-slate-900/50 border border-slate-800/80 p-8 text-center text-xs text-slate-500">
            No transactions logged yet.
          </div>
        ) : (
          <div className="space-y-2">
            {visibleTransactions.map((tx) => {
              const isOutflow =
                tx.type === 'spend' ||
                (tx.type === 'sync_adjustment' && tx.amount < 0);
              const amountColor = isOutflow
                ? 'text-rose-300'
                : tx.type === 'transfer'
                  ? 'text-slate-200'
                  : 'text-emerald-300';
              const prefix = isOutflow
                ? '-'
                : tx.type === 'transfer'
                  ? '⇄ '
                  : '+';
              const displayTitle =
                tx.note || tx.tag || tx.type.replace('_', ' ');

              return (
                <div
                  key={tx.id}
                  className="flex items-center rounded-xl bg-slate-900/70 hover:bg-slate-900 border border-transparent hover:border-slate-800 transition"
                >
                  <button
                    type="button"
                    onClick={(e) => handleTransactionTap(e, tx)}
                    onDoubleClick={() => {
                      lastTapRef.current = null;
                      onEditTransaction(tx);
                    }}
                    className="flex-1 min-w-0 text-left flex items-center justify-between pl-4 pr-2 py-3 text-sm active:scale-[0.99] touch-manipulation select-none"
                  >
                    <div className="min-w-0 pr-3">
                      <p className="font-medium capitalize truncate">
                        {displayTitle}
                      </p>
                      <p className="text-xs text-slate-400 truncate">
                        {formatDateBadge(tx.effectiveDate)} •{' '}
                        {tx.account === 'on_hand' ? 'Cash' : 'Bank'}
                        {tx.note && tx.tag ? ` • ${tx.tag}` : ''}
                        {tx.type === 'spend' && tx.affectsBudget === false
                          ? ' • Balance only'
                          : ''}
                      </p>
                    </div>
                    <span
                      className={`font-semibold tabular-nums shrink-0 ${amountColor}`}
                    >
                      {prefix}฿{Math.abs(tx.amount).toLocaleString()}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onEditTransaction(tx)}
                    aria-label={`Edit ${displayTitle}`}
                    title="Edit entry"
                    className="p-3 text-slate-500 hover:text-slate-200 focus:text-emerald-400 transition shrink-0"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}

            {(remainingCount > 0 || visibleCount > PAGE_SIZE) && (
              <div className="flex items-center justify-center gap-2 pt-2">
                {remainingCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
                    className="px-4 py-2 rounded-xl bg-slate-900 border border-slate-800 hover:border-slate-700 text-xs font-semibold text-slate-300 flex items-center gap-1.5 transition"
                  >
                    <ChevronDown className="w-3.5 h-3.5" />
                    Show more ({remainingCount} older)
                  </button>
                )}
                {visibleCount > PAGE_SIZE && (
                  <button
                    type="button"
                    onClick={() => setVisibleCount(PAGE_SIZE)}
                    className="px-3.5 py-2 rounded-xl bg-slate-900/60 border border-slate-800/80 hover:border-slate-700 text-xs font-medium text-slate-400 flex items-center gap-1 transition"
                  >
                    <ChevronUp className="w-3.5 h-3.5" />
                    Show latest {PAGE_SIZE}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
