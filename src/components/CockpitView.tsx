import { useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Pencil,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { type BudgetCycle, type Transaction, type TxType } from '../db/schema';
import {
  computeBalances,
  daysBetweenInclusive,
  deriveSyncDiscrepancyGroups,
  getTransactionTags,
  offsetIsoDate,
  roundCurrency,
} from '../logic/allowance';
import { useAnimatedNumber } from '../hooks/useAnimatedNumber';

const PAGE_SIZE = 20;
type ActivityFilter = 'all' | Exclude<TxType, 'sync_adjustment'>;

interface CockpitViewProps {
  cycle: BudgetCycle;
  transactions: Transaction[];
  balances: ReturnType<typeof computeBalances>;
  lockedAllowance: number;
  today: string;
  onOpenSync: () => void;
  onEditTransaction: (tx: Transaction) => void;
  onAttributeSyncGroup: (syncGroupId: string) => void;
  onResolveSyncGroup: (syncGroupId: string) => void;
}

function formatSignedBaht(amount: number): string {
  const sign = amount < 0 ? '-' : '+';
  return `${sign}฿${Math.abs(amount).toLocaleString()}`;
}

export function CockpitView({
  cycle,
  transactions,
  balances,
  lockedAllowance,
  today,
  onOpenSync,
  onEditTransaction,
  onAttributeSyncGroup,
  onResolveSyncGroup,
}: CockpitViewProps) {
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<ActivityFilter>('all');
  const [tagFilter, setTagFilter] = useState<string | null>(null);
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
  const animatedLeftToday = useAnimatedNumber(leftToday);
  const animatedOnHand = useAnimatedNumber(balances.onHand);
  const animatedBank = useAnimatedNumber(balances.bank);
  const remainingDays = daysBetweenInclusive(today, cycle.endDate);
  const isPastDeadline = today > cycle.endDate;

  const isAssetCapped =
    balances.total < Math.max(0, balances.remainingBudget - balances.bufferReserve);
  const spentTodayPct =
    lockedAllowance > 0
      ? Math.min(100, Math.max(0, Math.round((spentToday / lockedAllowance) * 100)))
      : spentToday > 0
        ? 100
        : 0;
  const remainingTodayPct = lockedAllowance > 0 ? Math.max(0, 100 - spentTodayPct) : 0;

  const paceColor =
    leftToday < 0
      ? 'text-rose-400'
      : spentToday >= lockedAllowance * 0.8 && lockedAllowance > 0
        ? 'text-amber-400'
        : 'text-emerald-400';

  const paceBarColor =
    leftToday < 0
      ? 'bg-rose-500'
      : spentToday >= lockedAllowance * 0.8 && lockedAllowance > 0
        ? 'bg-amber-400'
        : 'bg-emerald-500';

  const leftTodayText = `฿${animatedLeftToday.toLocaleString()}`;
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

  const usedTags = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const tx of transactions) {
      if (tx.type === 'sync_adjustment') continue;
      for (const t of getTransactionTags(tx)) {
        const key = t.toLowerCase();
        const curr = counts.get(key);
        if (curr) curr.count += 1;
        else counts.set(key, { label: t, count: 1 });
      }
    }
    return Array.from(counts.values())
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      .map((entry) => entry.label);
  }, [transactions]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isFiltered =
    normalizedQuery.length > 0 || typeFilter !== 'all' || tagFilter !== null;

  const filteredTransactions = useMemo(() => {
    if (!isFiltered) return transactions;
    const tagFilterKey = tagFilter ? tagFilter.toLowerCase() : null;
    return transactions.filter((tx) => {
      if (typeFilter !== 'all' && tx.type !== typeFilter) return false;
      const txTags = getTransactionTags(tx);
      if (
        tagFilterKey &&
        !txTags.some((t) => t.toLowerCase() === tagFilterKey)
      ) {
        return false;
      }
      if (!normalizedQuery) return true;
      const haystack = [
        tx.note ?? '',
        txTags.join(' '),
        tx.type.replace('_', ' '),
        String(Math.abs(tx.amount)),
        tx.account === 'on_hand' ? 'cash on-hand' : 'bank',
        tx.effectiveDate,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [transactions, isFiltered, typeFilter, tagFilter, normalizedQuery]);

  const filteredNetTotal = useMemo(() => {
    if (!isFiltered) return 0;
    return roundCurrency(
      filteredTransactions.reduce((sum, tx) => sum + Math.abs(tx.amount), 0)
    );
  }, [filteredTransactions, isFiltered]);

  const visibleTransactions = filteredTransactions.slice(0, visibleCount);
  const remainingCount = filteredTransactions.length - visibleTransactions.length;
  const pendingSyncGroups = deriveSyncDiscrepancyGroups(transactions).filter(
    (g) => !g.resolved
  );

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-start">
      {/* Left Column: Hero Card + Account Cards */}
      <div className="space-y-5">
        <section className="rounded-2xl bg-slate-900 border border-slate-800 p-6 md:p-8 text-center overflow-hidden">
          <p className="text-xs uppercase tracking-wider text-slate-400">
            Left Today
          </p>
          <p
            className={`${heroSizeClass} font-bold tabular-nums mt-1 break-all transition-colors duration-200 ${paceColor}`}
          >
            {leftTodayText}
          </p>

          {/* Daily Allowance Pace Bar */}
          {lockedAllowance > 0 && (
            <div className="max-w-xs mx-auto mt-3 space-y-1.5">
              <div className="h-1.5 rounded-full bg-slate-950 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ease-out ${paceBarColor}`}
                  style={{
                    width: `${leftToday < 0 ? 100 : remainingTodayPct}%`,
                  }}
                />
              </div>
              {spentToday > 0 && (
                <p className="text-[11px] text-slate-400 tabular-nums">
                  Spent ฿{spentToday.toLocaleString()} today ({spentTodayPct}%
                  of limit)
                </p>
              )}
            </div>
          )}

          <p className="text-sm text-slate-400 mt-2.5">
            Morning limit: ฿{lockedAllowance.toLocaleString()} •{' '}
            {isPastDeadline
              ? 'Cycle ended'
              : `${remainingDays} ${remainingDays === 1 ? 'day' : 'days'} left`}
          </p>
          {balances.remainingBudget < 0 ? (
            <p className="text-xs text-rose-400/90 mt-1 tabular-nums">
              Over budget by ฿
              {Math.abs(balances.remainingBudget).toLocaleString()} (cap ฿
              {balances.effectiveBudgetCap.toLocaleString()})
            </p>
          ) : (
            <p className="text-xs text-slate-500 mt-1 tabular-nums">
              Budget left: ฿{balances.remainingBudget.toLocaleString()} of ฿
              {balances.effectiveBudgetCap.toLocaleString()}
              {balances.bufferReserve > 0
                ? ` (฿${balances.bufferReserve.toLocaleString()} buffer)`
                : ''}
            </p>
          )}
          {isAssetCapped && (
            <p className="text-[11px] text-amber-300/80 mt-1 tabular-nums">
              Allowance capped by ฿{balances.total.toLocaleString()} total cash
              + bank
            </p>
          )}
        </section>

        <section className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={onOpenSync}
            className="btn-press min-w-0 rounded-2xl bg-slate-900 border border-slate-800 p-4 md:p-5 text-left hover:border-slate-700"
          >
            <p className="text-xs text-slate-400">ON-HAND CASH</p>
            <p className="text-xl md:text-2xl font-semibold tabular-nums mt-1 truncate">
              ฿{animatedOnHand.toLocaleString()}
            </p>
          </button>
          <button
            type="button"
            onClick={onOpenSync}
            className="btn-press min-w-0 rounded-2xl bg-slate-900 border border-slate-800 p-4 md:p-5 text-left hover:border-slate-700"
          >
            <p className="text-xs text-slate-400">BANK ACCOUNT</p>
            <p className="text-xl md:text-2xl font-semibold tabular-nums mt-1 truncate">
              ฿{animatedBank.toLocaleString()}
            </p>
          </button>
        </section>
      </div>

      {/* Right Column: Unattributed Discrepancies + Recent Activity */}
      <section className="space-y-4">
        {pendingSyncGroups.length > 0 && (
          <div className="space-y-2.5">
            <h2 className="text-xs uppercase tracking-wider text-amber-300/90 font-semibold">
              Unattributed Sync Discrepancies ({pendingSyncGroups.length})
            </h2>
            {pendingSyncGroups.map((g) => (
              <div
                key={g.syncGroupId}
                className="rounded-2xl bg-amber-500/10 border border-amber-500/30 p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-xs font-semibold text-amber-200">
                      Balance Sync • {formatDateBadge(g.effectiveDate)}
                    </p>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      {g.netBudgetDeduction > 0
                        ? `Net -฿${g.netBudgetDeduction.toLocaleString()} deducted from budget`
                        : 'No net budget deduction'}
                    </p>
                  </div>
                  <div className="flex flex-wrap justify-end gap-1.5 text-xs font-semibold tabular-nums">
                    {g.cashDiff !== 0 && (
                      <span
                        className={`px-2 py-0.5 rounded-lg bg-slate-950/70 ${
                          g.cashDiff < 0 ? 'text-rose-300' : 'text-emerald-300'
                        }`}
                      >
                        Cash {formatSignedBaht(g.cashDiff)}
                      </span>
                    )}
                    {g.bankDiff !== 0 && (
                      <span
                        className={`px-2 py-0.5 rounded-lg bg-slate-950/70 ${
                          g.bankDiff < 0 ? 'text-rose-300' : 'text-emerald-300'
                        }`}
                      >
                        Bank {formatSignedBaht(g.bankDiff)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onAttributeSyncGroup(g.syncGroupId)}
                    className="flex-1 py-2 px-3 rounded-xl bg-amber-400 text-slate-950 text-xs font-bold flex items-center justify-center gap-1.5 hover:bg-amber-300 transition"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Attribute
                  </button>
                  <button
                    type="button"
                    onClick={() => onResolveSyncGroup(g.syncGroupId)}
                    className="py-2 px-3 rounded-xl bg-slate-900/80 border border-slate-700/80 text-slate-300 hover:text-white text-xs font-semibold flex items-center gap-1 transition"
                  >
                    <Check className="w-3.5 h-3.5" />
                    Keep Remainder
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs uppercase tracking-wider text-slate-500">
              Recent Activity
              {filteredTransactions.length > PAGE_SIZE
                ? ` (${visibleTransactions.length} of ${filteredTransactions.length})`
                : isFiltered
                  ? ` (${filteredTransactions.length})`
                  : ''}
            </h2>
            <span className="text-[11px] text-slate-500">
              {isFiltered && filteredTransactions.length > 0
                ? `Total ฿${filteredNetTotal.toLocaleString()}`
                : 'Double-tap or click edit'}
            </span>
          </div>

          {transactions.length >= 4 && (
            <div className="space-y-2">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setVisibleCount(PAGE_SIZE);
                  }}
                  placeholder="Search note, tag, or amount..."
                  aria-label="Search transactions"
                  className="w-full rounded-xl bg-slate-900 border border-slate-800 pl-8 pr-8 py-2 text-xs placeholder:text-slate-500 focus:outline-none focus:border-slate-600 transition-colors"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setVisibleCount(PAGE_SIZE);
                    }}
                    aria-label="Clear search"
                    className="btn-press absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-200"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                {(
                  [
                    { id: 'all', label: 'All' },
                    { id: 'spend', label: 'Spend' },
                    { id: 'income', label: 'Income' },
                    { id: 'transfer', label: 'Transfer' },
                  ] as const
                ).map((chip) => (
                  <button
                    type="button"
                    key={chip.id}
                    onClick={() => {
                      setTypeFilter(chip.id);
                      setVisibleCount(PAGE_SIZE);
                    }}
                    className={`btn-press px-2.5 py-1 rounded-full text-[11px] font-medium shrink-0 border ${
                      typeFilter === chip.id
                        ? 'bg-slate-200 border-slate-200 text-slate-950'
                        : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {chip.label}
                  </button>
                ))}
                {usedTags.length > 0 && (
                  <>
                    <span
                      aria-hidden="true"
                      className="w-px h-4 bg-slate-800 shrink-0 mx-0.5"
                    />
                    {usedTags.map((t) => {
                      const active =
                        tagFilter !== null &&
                        tagFilter.toLowerCase() === t.toLowerCase();
                      return (
                        <button
                          type="button"
                          key={t}
                          onClick={() => {
                            setTagFilter(active ? null : t);
                            setVisibleCount(PAGE_SIZE);
                          }}
                          className={`btn-press px-2.5 py-1 rounded-full text-[11px] font-medium shrink-0 border ${
                            active
                              ? 'bg-emerald-500 border-emerald-500 text-slate-950 font-semibold'
                              : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {t}
                        </button>
                      );
                    })}
                  </>
                )}
              </div>
            </div>
          )}

          {transactions.length === 0 ? (
            <div className="rounded-2xl bg-slate-900/50 border border-slate-800/80 p-8 text-center text-xs text-slate-500">
              No transactions logged yet.
            </div>
          ) : filteredTransactions.length === 0 ? (
            <div className="rounded-2xl bg-slate-900/50 border border-slate-800/80 p-6 text-center space-y-2">
              <p className="text-xs text-slate-400">
                No matching transactions found.
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setTypeFilter('all');
                  setTagFilter(null);
                }}
                className="btn-press text-xs font-semibold text-emerald-400 hover:text-emerald-300"
              >
                Reset filters
              </button>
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
                const txTags = getTransactionTags(tx);
                const displayTitle =
                  tx.note ||
                  (txTags.length > 0
                    ? txTags.join(' · ')
                    : tx.type.replace('_', ' '));
                const showTagPills =
                  Boolean(tx.note) &&
                  txTags.length > 0 &&
                  tx.type !== 'sync_adjustment';
                const accountSummary =
                  tx.type === 'transfer' && tx.toAccount
                    ? `${tx.account === 'on_hand' ? 'Cash' : 'Bank'} → ${tx.toAccount === 'on_hand' ? 'Cash' : 'Bank'}`
                    : tx.account === 'on_hand'
                      ? 'Cash'
                      : 'Bank';

                return (
                  <div
                    key={tx.id}
                    className="flex items-center rounded-xl bg-slate-900/70 hover:bg-slate-900 border border-transparent hover:border-slate-800 transition-colors"
                  >
                    <button
                      type="button"
                      onClick={(e) => handleTransactionTap(e, tx)}
                      onDoubleClick={() => {
                        lastTapRef.current = null;
                        onEditTransaction(tx);
                      }}
                      className="btn-press flex-1 min-w-0 text-left flex items-center justify-between pl-4 pr-2 py-3 text-sm select-none"
                    >
                      <div className="min-w-0 pr-3">
                        <p className="font-medium capitalize truncate">
                          {displayTitle}
                        </p>
                        <p className="text-xs text-slate-400 truncate">
                          {formatDateBadge(tx.effectiveDate)} • {accountSummary}
                          {tx.type === 'spend' && tx.affectsBudget === false
                            ? ' • Balance only'
                            : ''}
                        </p>
                        {showTagPills && (
                          <div className="flex flex-wrap gap-1 mt-1">
                            {txTags.map((t) => (
                              <span
                                key={t}
                                className="px-1.5 py-0.5 rounded-md bg-slate-800/90 text-[10px] font-medium text-slate-300"
                              >
                                {t}
                              </span>
                            ))}
                          </div>
                        )}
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
                      className="btn-press min-w-10 min-h-10 flex items-center justify-center p-2.5 text-slate-500 hover:text-slate-200 focus:text-emerald-400 shrink-0"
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
                      className="btn-press px-4 py-2 rounded-xl bg-slate-900 border border-slate-800 hover:border-slate-700 text-xs font-semibold text-slate-300 flex items-center gap-1.5"
                    >
                      <ChevronDown className="w-3.5 h-3.5" />
                      Show more ({remainingCount} older)
                    </button>
                  )}
                  {visibleCount > PAGE_SIZE && (
                    <button
                      type="button"
                      onClick={() => setVisibleCount(PAGE_SIZE)}
                      className="btn-press px-3.5 py-2 rounded-xl bg-slate-900/60 border border-slate-800/80 hover:border-slate-700 text-xs font-medium text-slate-400 flex items-center gap-1"
                    >
                      <ChevronUp className="w-3.5 h-3.5" />
                      Show latest {PAGE_SIZE}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
