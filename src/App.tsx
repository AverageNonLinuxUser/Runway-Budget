import { useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  Plus,
  RefreshCw,
  ArrowRightLeft,
  Undo2,
  Calendar,
  Trash2,
  Wallet,
  BarChart3,
  Settings,
  Lock,
  Unlock,
  X,
} from 'lucide-react';
import {
  db,
  DEFAULT_TAGS,
  requestPersistence,
  type Account,
  type AppSettings,
  type Transaction,
  type TxType,
} from './db/schema';
import {
  addTransaction,
  deleteTransaction,
  refreshTodaySnapshot,
  restoreTransaction,
  saveSettings,
  syncActualBalances,
  updateTransaction,
} from './db/repository';
import {
  computeBalances,
  daysBetweenInclusive,
  getLocalDateString,
} from './logic/allowance';
import { StatsView } from './components/StatsView';
import { ConfigsView } from './components/ConfigsView';

export default function App() {
  const today = getLocalDateString();
  const yesterday = getLocalDateString(-1);
  const twoDaysAgo = getLocalDateString(-2);

  const activeCycle = useLiveQuery(async () => {
    const cycle = await db.cycles.where('status').equals('active').first();
    return cycle ?? null;
  });

  const appSettings = useLiveQuery(async (): Promise<AppSettings> => {
    const saved = await db.settings.get('default');
    return (
      saved ?? {
        id: 'default',
        tags: DEFAULT_TAGS,
        defaultAccount: 'on_hand',
        readOnly: false,
      }
    );
  });

  const transactions = useLiveQuery(
    () =>
      activeCycle
        ? db.transactions
            .where('cycleId')
            .equals(activeCycle.id)
            .reverse()
            .sortBy('createdAt')
        : [],
    [activeCycle?.id]
  );

  const todaySnapshot = useLiveQuery(() => db.dailySnapshots.get(today), [today]);

  // Navigation & Modals
  const [activeTab, setActiveTab] = useState<'cockpit' | 'stats' | 'configs'>(
    'cockpit'
  );
  const [logOpen, setLogOpen] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [inspectTx, setInspectTx] = useState<Transaction | null>(null);
  const [toastBanner, setToastBanner] = useState<{
    label: string;
    undo?: () => Promise<void>;
  } | null>(null);

  // Quick-Log / Edit Form State
  const [editingTx, setEditingTx] = useState<Transaction | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [txType, setTxType] = useState<TxType>('spend');
  const [account, setAccount] = useState<Account>('on_hand');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [effectiveDate, setEffectiveDate] = useState(today);
  const [tag, setTag] = useState('');
  const [incomeAffectsBudget, setIncomeAffectsBudget] = useState(false);
  const dateInputRef = useRef<HTMLInputElement>(null);

  // Sync Form State
  const [syncCash, setSyncCash] = useState('');
  const [syncBank, setSyncBank] = useState('');
  const [syncDeductsBudget, setSyncDeductsBudget] = useState(true);

  // Initial Cycle Setup State
  const [initBudget, setInitBudget] = useState('3000');
  const [initCash, setInitCash] = useState('500');
  const [initBank, setInitBank] = useState('10000');
  const [endDate, setEndDate] = useState(getLocalDateString(14));

  const isReadOnly = Boolean(appSettings?.readOnly);

  useEffect(() => {
    requestPersistence();
    const params = new URLSearchParams(window.location.search);
    if (params.get('action') === 'log') {
      const acc = params.get('account') as Account | null;
      openNewLog(acc === 'on_hand' || acc === 'bank' ? acc : undefined);
    }
  }, []);

  useEffect(() => {
    if (activeCycle && !todaySnapshot) {
      refreshTodaySnapshot(activeCycle);
    }
  }, [activeCycle, todaySnapshot]);

  const showToast = (label: string, undo?: () => Promise<void>) => {
    setToastBanner({ label, undo });
    setTimeout(() => {
      setToastBanner((curr) => (curr?.label === label ? null : curr));
    }, 5000);
  };

  const toggleReadOnly = async () => {
    if (!appSettings) return;
    const next = !isReadOnly;
    await saveSettings(appSettings.tags, appSettings.defaultAccount, next);
    showToast(next ? 'Read-only lock enabled' : 'Editing unlocked');
  };

  const openNewLog = (presetAccount?: Account) => {
    if (isReadOnly) {
      showToast('Read-only mode is on — unlock to log');
      return;
    }
    setEditingTx(null);
    setConfirmDelete(false);
    setTxType('spend');
    setAccount(presetAccount ?? appSettings?.defaultAccount ?? 'on_hand');
    setAmount('');
    setNote('');
    setEffectiveDate(today);
    setTag('');
    setIncomeAffectsBudget(false);
    setLogOpen(true);
  };

  const handleTransactionClick = (tx: Transaction) => {
    if (isReadOnly) {
      setInspectTx(tx);
      return;
    }
    setEditingTx(tx);
    setConfirmDelete(false);
    setTxType(tx.type === 'sync_adjustment' ? 'spend' : tx.type);
    setAccount(tx.account);
    setAmount(String(Math.abs(tx.amount)));
    setNote(tx.note ?? '');
    setEffectiveDate(tx.effectiveDate);
    setTag(tx.tag ?? '');
    setIncomeAffectsBudget(Boolean(tx.affectsBudget));
    setLogOpen(true);
  };

  const openSyncModal = (onHand: number, bank: number) => {
    if (isReadOnly) {
      showToast('Read-only mode is on — unlock to sync');
      return;
    }
    setSyncCash(String(onHand));
    setSyncBank(String(bank));
    setSyncOpen(true);
  };

  // 1. First-Run Cycle Setup Screen
  if (activeCycle === undefined || appSettings === undefined) return null;
  if (!activeCycle) {
    const startCycle = async (e: React.FormEvent) => {
      e.preventDefault();
      const cycle = {
        id: crypto.randomUUID(),
        startDate: today,
        endDate,
        totalBudget: Number(initBudget) || 0,
        initialOnHand: Number(initCash) || 0,
        initialBank: Number(initBank) || 0,
        bufferPercent: 0,
        status: 'active' as const,
      };
      await db.cycles.add(cycle);
      await refreshTodaySnapshot(cycle);
    };

    return (
      <div className="min-h-[100dvh] w-full bg-slate-950 text-slate-100 p-6 flex flex-col justify-center items-center">
        <div className="w-full max-w-md">
          <h1 className="text-2xl font-bold mb-2">Start Budget Cycle</h1>
          <p className="text-xs text-slate-400 mb-6">
            Set your spending cap separately from your actual bank and cash
            balances.
          </p>
          <form onSubmit={startCycle} className="space-y-4">
            <label className="block">
              <span className="text-sm font-medium text-emerald-400">
                Cycle Spending Budget (฿)
              </span>
              <input
                type="number"
                inputMode="decimal"
                value={initBudget}
                onChange={(e) => setInitBudget(e.target.value)}
                className="mt-1 w-full rounded-xl bg-slate-900 border border-emerald-500/40 p-3 text-lg"
              />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-xs text-slate-400">On-Hand Cash (฿)</span>
                <input
                  type="number"
                  inputMode="decimal"
                  value={initCash}
                  onChange={(e) => setInitCash(e.target.value)}
                  className="mt-1 w-full rounded-xl bg-slate-900 border border-slate-800 p-3 text-base"
                />
              </label>
              <label className="block">
                <span className="text-xs text-slate-400">Bank Account (฿)</span>
                <input
                  type="number"
                  inputMode="decimal"
                  value={initBank}
                  onChange={(e) => setInitBank(e.target.value)}
                  className="mt-1 w-full rounded-xl bg-slate-900 border border-slate-800 p-3 text-base"
                />
              </label>
            </div>
            <label className="block">
              <span className="text-sm text-slate-400">Deadline Date</span>
              <input
                type="date"
                value={endDate}
                min={today}
                onChange={(e) => setEndDate(e.target.value)}
                className="mt-1 w-full rounded-xl bg-slate-900 border border-slate-800 p-3 text-lg"
              />
            </label>
            <button
              type="submit"
              className="w-full py-3.5 rounded-xl bg-emerald-500 text-slate-950 font-semibold text-lg"
            >
              Start Runway
            </button>
          </form>
        </div>
      </div>
    );
  }

  // 2. Derived Metrics
  const txs = transactions ?? [];
  const balances = computeBalances(activeCycle, txs);
  const lockedAllowance = todaySnapshot?.lockedAllowance ?? 0;
  const spentToday = txs
    .filter((t) => t.type === 'spend' && t.effectiveDate === today)
    .reduce((sum, t) => sum + t.amount, 0);
  const leftToday = lockedAllowance - spentToday;
  const remainingDays = daysBetweenInclusive(today, activeCycle.endDate);
  const cycleBudgetCap =
    activeCycle.totalBudget ??
    activeCycle.initialOnHand + activeCycle.initialBank;

  const paceColor =
    leftToday < 0
      ? 'text-rose-400'
      : spentToday >= lockedAllowance * 0.8
        ? 'text-amber-400'
        : 'text-emerald-400';

  const formatDateBadge = (iso: string) => {
    if (iso === today) return 'Today';
    if (iso === yesterday) return 'Yesterday';
    if (iso === twoDaysAgo) return '2 days ago';
    const [, m, d] = iso.split('-');
    return `${d}/${m}`;
  };

  const handleSaveLog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReadOnly) return;
    const num = Number(amount);
    if (!num || num <= 0) return;

    const payload = {
      type: txType,
      amount: num,
      account,
      toAccount:
        txType === 'transfer'
          ? account === 'bank'
            ? ('on_hand' as Account)
            : ('bank' as Account)
          : undefined,
      affectsBudget:
        txType === 'spend'
          ? true
          : txType === 'income'
            ? incomeAffectsBudget
            : false,
      tag: tag || undefined,
      note: note.trim() || undefined,
      effectiveDate,
    };

    if (editingTx) {
      const previousCopy = { ...editingTx };
      await updateTransaction(activeCycle, editingTx.id, payload);
      setLogOpen(false);
      showToast('Entry updated', () =>
        restoreTransaction(activeCycle, previousCopy)
      );
    } else {
      const id = await addTransaction(activeCycle, payload);
      setLogOpen(false);
      showToast('Entry logged', async () => {
        await deleteTransaction(activeCycle, id);
      });
    }
  };

  const handleDelete = async () => {
    if (!editingTx || isReadOnly) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    const deletedCopy = await deleteTransaction(activeCycle, editingTx.id);
    setLogOpen(false);
    if (deletedCopy) {
      showToast('Entry deleted', () =>
        restoreTransaction(activeCycle, deletedCopy)
      );
    }
  };

  const handleSync = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReadOnly) return;
    await syncActualBalances(
      activeCycle,
      Number(syncCash) || 0,
      Number(syncBank) || 0,
      syncDeductsBudget
    );
    setSyncOpen(false);
    showToast('Balances synced');
  };

  const isCustomDate =
    effectiveDate !== today &&
    effectiveDate !== yesterday &&
    effectiveDate !== twoDaysAgo;

  return (
    <div className="min-h-[100dvh] w-full bg-slate-950 text-slate-100 flex flex-col">
      {/* Extra bottom padding on mobile so nothing ever scrolls behind the bottom bar */}
      <main className="flex-1 w-full max-w-6xl mx-auto p-5 md:p-8 pb-36 md:pb-12 space-y-6">
        {/* Top Bar: 3-Tab Switcher + Read-Only Lock + Desktop Action Buttons */}
        <header className="flex flex-wrap items-center justify-between gap-3">
          <nav className="flex-1 min-w-[240px] max-w-md grid grid-cols-3 gap-1 bg-slate-900 border border-slate-800 p-1 rounded-2xl">
            <button
              type="button"
              onClick={() => setActiveTab('cockpit')}
              className={`py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition ${
                activeTab === 'cockpit'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400'
              }`}
            >
              <Wallet className="w-3.5 h-3.5" /> Cockpit
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('stats')}
              className={`py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition ${
                activeTab === 'stats'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" /> Stats
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('configs')}
              className={`py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 transition ${
                activeTab === 'configs'
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400'
              }`}
            >
              <Settings className="w-3.5 h-3.5" /> Configs
            </button>
          </nav>

          <div className="flex items-center gap-2">
            {/* Read-Only Lock Toggle */}
            <button
              type="button"
              onClick={toggleReadOnly}
              aria-pressed={isReadOnly}
              title={
                isReadOnly
                  ? 'Read-only mode active (tap to unlock)'
                  : 'Tap to lock logs against accidental edits'
              }
              className={`h-10 px-3.5 rounded-xl border text-xs font-semibold flex items-center gap-1.5 transition ${
                isReadOnly
                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                  : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              {isReadOnly ? (
                <>
                  <Lock className="w-3.5 h-3.5" />
                  <span>Read-Only</span>
                </>
              ) : (
                <>
                  <Unlock className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Editable</span>
                </>
              )}
            </button>

            {/* Desktop-Only Top Actions (prevents bottom bar from covering anything on PC) */}
            <div className="hidden md:flex items-center gap-2">
              <button
                type="button"
                onClick={() => openSyncModal(balances.onHand, balances.bank)}
                className={`h-10 px-3.5 rounded-xl bg-slate-900 border border-slate-800 text-xs font-semibold flex items-center gap-1.5 transition ${
                  isReadOnly
                    ? 'opacity-40 cursor-not-allowed text-slate-500'
                    : 'text-slate-200 hover:border-slate-700'
                }`}
              >
                <RefreshCw className="w-3.5 h-3.5" /> Sync
              </button>
              <button
                type="button"
                onClick={() => openNewLog()}
                className={`h-10 px-4 rounded-xl text-xs font-bold flex items-center gap-1.5 transition ${
                  isReadOnly
                    ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
                    : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
                }`}
              >
                <Plus className="w-4 h-4" /> Log
              </button>
            </div>
          </div>
        </header>

        {/* Read-Only Status Banner */}
        {isReadOnly && (
          <div className="rounded-xl bg-amber-500/10 border border-amber-500/25 px-4 py-2.5 flex items-center justify-between text-xs text-amber-200">
            <span className="flex items-center gap-2">
              <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              Read-only mode is active. Logs cannot be added, edited, or
              deleted.
            </span>
            <button
              type="button"
              onClick={toggleReadOnly}
              className="font-semibold text-amber-300 underline ml-3 shrink-0"
            >
              Unlock
            </button>
          </div>
        )}

        {activeTab === 'stats' ? (
          <StatsView
            cycle={activeCycle}
            transactions={txs}
            lockedAllowance={lockedAllowance}
          />
        ) : activeTab === 'configs' ? (
          <ConfigsView
            cycle={activeCycle}
            currentOnHand={balances.onHand}
            currentBank={balances.bank}
            settings={appSettings}
            onNotify={(msg) => showToast(msg)}
          />
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-start">
            {/* Left Column: Hero Card + Account Cards */}
            <div className="space-y-5">
              <section className="rounded-2xl bg-slate-900 border border-slate-800 p-6 md:p-8 text-center">
                <p className="text-xs uppercase tracking-wider text-slate-400">
                  Left Today
                </p>
                <p
                  className={`text-5xl md:text-6xl font-bold tabular-nums mt-1 ${paceColor}`}
                >
                  ฿{leftToday.toLocaleString()}
                </p>
                <p className="text-sm text-slate-400 mt-2">
                  Morning limit: ฿{lockedAllowance.toLocaleString()} •{' '}
                  {remainingDays} days left
                </p>
                <p className="text-xs text-slate-500 mt-1">
                  Budget left: ฿
                  {Math.max(0, balances.remainingBudget).toLocaleString()} of ฿
                  {cycleBudgetCap.toLocaleString()}
                </p>
              </section>

              <section className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => openSyncModal(balances.onHand, balances.bank)}
                  className="rounded-2xl bg-slate-900 border border-slate-800 p-4 md:p-5 text-left active:scale-[0.98] hover:border-slate-700 transition"
                >
                  <p className="text-xs text-slate-400">ON-HAND CASH</p>
                  <p className="text-xl md:text-2xl font-semibold tabular-nums mt-1">
                    ฿{balances.onHand.toLocaleString()}
                  </p>
                </button>
                <button
                  type="button"
                  onClick={() => openSyncModal(balances.onHand, balances.bank)}
                  className="rounded-2xl bg-slate-900 border border-slate-800 p-4 md:p-5 text-left active:scale-[0.98] hover:border-slate-700 transition"
                >
                  <p className="text-xs text-slate-400">BANK ACCOUNT</p>
                  <p className="text-xl md:text-2xl font-semibold tabular-nums mt-1">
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
                </h2>
                <span className="text-[11px] text-slate-500">
                  {isReadOnly ? 'Tap to view' : 'Tap to edit'}
                </span>
              </div>
              {txs.length === 0 ? (
                <div className="rounded-2xl bg-slate-900/50 border border-slate-800/80 p-8 text-center text-xs text-slate-500">
                  No transactions logged yet.
                </div>
              ) : (
                <div className="space-y-2">
                  {txs.slice(0, 20).map((tx) => (
                    <button
                      key={tx.id}
                      type="button"
                      onClick={() => handleTransactionClick(tx)}
                      className="w-full text-left flex items-center justify-between rounded-xl bg-slate-900/70 hover:bg-slate-900 border border-transparent hover:border-slate-800 px-4 py-3 text-sm transition active:scale-[0.99]"
                    >
                      <div className="min-w-0 pr-3">
                        <p className="font-medium capitalize truncate">
                          {tx.note || tx.tag || tx.type.replace('_', ' ')}
                        </p>
                        <p className="text-xs text-slate-400 truncate">
                          {formatDateBadge(tx.effectiveDate)} •{' '}
                          {tx.account === 'on_hand' ? 'Cash' : 'Bank'}
                          {tx.note && tx.tag ? ` • ${tx.tag}` : ''}
                        </p>
                      </div>
                      <span
                        className={`font-semibold tabular-nums shrink-0 ${
                          tx.type === 'spend'
                            ? 'text-rose-300'
                            : 'text-emerald-300'
                        }`}
                      >
                        {tx.type === 'spend'
                          ? '-'
                          : tx.type === 'transfer'
                            ? '⇄ '
                            : '+'}
                        ฿{Math.abs(tx.amount).toLocaleString()}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </main>

      {/* Toast / Undo Banner */}
      {toastBanner && (
        <div className="fixed bottom-24 md:bottom-6 left-1/2 -translate-x-1/2 w-[90%] max-w-sm bg-slate-800 border border-slate-700 rounded-xl px-4 py-3 flex items-center justify-between shadow-lg z-40">
          <span className="text-sm">{toastBanner.label}</span>
          {toastBanner.undo && (
            <button
              onClick={async () => {
                await toastBanner.undo?.();
                setToastBanner(null);
              }}
              className="flex items-center gap-1.5 text-emerald-400 font-semibold text-sm"
            >
              <Undo2 className="w-4 h-4" /> Undo
            </button>
          )}
        </div>
      )}

      {/* Mobile-Only Thumb-Zone Bottom Bar (hidden on md+ so PC buttons are never covered) */}
      <footer className="md:hidden fixed bottom-0 inset-x-0 bg-slate-950/90 backdrop-blur border-t border-slate-800 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] pointer-events-none z-30">
        <div className="w-full max-w-md mx-auto flex gap-3 pointer-events-auto">
          <button
            type="button"
            onClick={() => openSyncModal(balances.onHand, balances.bank)}
            className={`h-14 w-14 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-center transition ${
              isReadOnly ? 'opacity-40 text-slate-500' : 'text-slate-300'
            }`}
            aria-label="Sync Accounts"
          >
            <RefreshCw className="w-5 h-5" />
          </button>
          <button
            type="button"
            onClick={() => openNewLog()}
            className={`flex-1 h-14 rounded-2xl font-bold text-lg flex items-center justify-center gap-2 transition ${
              isReadOnly
                ? 'bg-slate-800 text-slate-400'
                : 'bg-emerald-500 text-slate-950 active:scale-[0.98]'
            }`}
          >
            {isReadOnly ? (
              <>
                <Lock className="w-5 h-5" /> Read-Only
              </>
            ) : (
              <>
                <Plus className="w-6 h-6" /> Log
              </>
            )}
          </button>
        </div>
      </footer>

      {/* Read-Only Entry Detail Modal */}
      {inspectTx && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-5 z-50">
          <div className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-xs uppercase tracking-wider text-amber-300 flex items-center gap-1.5 font-semibold">
                <Lock className="w-3.5 h-3.5" /> Entry Details (Read-Only)
              </span>
              <button
                type="button"
                onClick={() => setInspectTx(null)}
                className="text-slate-400 hover:text-white"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-2 text-sm">
              <p className="text-2xl font-bold tabular-nums">
                {inspectTx.type === 'spend' ? '-' : '+'}฿
                {Math.abs(inspectTx.amount).toLocaleString()}
              </p>
              <p className="text-slate-300">
                <span className="text-slate-500">Type:</span>{' '}
                <span className="capitalize">
                  {inspectTx.type.replace('_', ' ')}
                </span>
              </p>
              <p className="text-slate-300">
                <span className="text-slate-500">Account:</span>{' '}
                {inspectTx.account === 'on_hand'
                  ? 'On-Hand Cash'
                  : 'Bank Account'}
              </p>
              <p className="text-slate-300">
                <span className="text-slate-500">Date:</span>{' '}
                {inspectTx.effectiveDate}
              </p>
              {inspectTx.tag && (
                <p className="text-slate-300">
                  <span className="text-slate-500">Tag:</span> {inspectTx.tag}
                </p>
              )}
              {inspectTx.note && (
                <p className="text-slate-300">
                  <span className="text-slate-500">Note:</span> {inspectTx.note}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => setInspectTx(null)}
              className="w-full h-11 rounded-xl bg-slate-800 font-semibold text-sm"
            >
              Close
            </button>
          </div>
        </div>
      )}

      {/* Quick-Log & Edit Bottom Sheet / Modal */}
      {logOpen && !isReadOnly && (
        <div className="fixed inset-0 bg-black/60 flex items-end md:items-center justify-center z-50">
          <form
            onSubmit={handleSaveLog}
            className="w-full max-w-md bg-slate-900 rounded-t-3xl md:rounded-3xl p-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-4 border border-slate-800"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                {editingTx ? 'Edit Entry' : 'New Entry'}
              </span>
              {editingTx && (
                <button
                  type="button"
                  onClick={handleDelete}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
                    confirmDelete
                      ? 'bg-rose-500 text-white'
                      : 'bg-rose-500/15 text-rose-300'
                  }`}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {confirmDelete ? 'Tap again to delete' : 'Delete'}
                </button>
              )}
            </div>

            <div className="grid grid-cols-3 gap-2 bg-slate-950 p-1 rounded-xl">
              {(['spend', 'transfer', 'income'] as TxType[]).map((mode) => (
                <button
                  type="button"
                  key={mode}
                  onClick={() => setTxType(mode)}
                  className={`py-2.5 rounded-lg text-sm font-semibold capitalize ${
                    txType === mode
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-400'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>

            <input
              type="number"
              inputMode="decimal"
              autoFocus={!editingTx}
              placeholder="฿ 0"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="w-full text-center text-4xl font-bold tabular-nums bg-transparent border-b border-slate-800 py-2 focus:outline-none focus:border-emerald-500"
            />

            <input
              type="text"
              placeholder="Add a note (e.g., Lunch, BTS top-up)..."
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={80}
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
            />

            {txType === 'transfer' ? (
              <button
                type="button"
                onClick={() =>
                  setAccount(account === 'bank' ? 'on_hand' : 'bank')
                }
                className="w-full h-12 rounded-xl bg-slate-800 flex items-center justify-center gap-2 font-medium"
              >
                <span>{account === 'bank' ? 'Bank' : 'On-Hand Cash'}</span>
                <ArrowRightLeft className="w-4 h-4 text-emerald-400" />
                <span>{account === 'bank' ? 'On-Hand Cash' : 'Bank'}</span>
              </button>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {(['on_hand', 'bank'] as Account[]).map((acc) => (
                  <button
                    type="button"
                    key={acc}
                    onClick={() => setAccount(acc)}
                    className={`h-12 rounded-xl font-medium border ${
                      account === acc
                        ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300'
                        : 'bg-slate-950 border-slate-800 text-slate-400'
                    }`}
                  >
                    {acc === 'on_hand' ? 'On-Hand Cash' : 'Bank Account'}
                  </button>
                ))}
              </div>
            )}

            {txType === 'income' && (
              <label className="flex items-center gap-2.5 text-xs text-slate-300 px-1">
                <input
                  type="checkbox"
                  checked={incomeAffectsBudget}
                  onChange={(e) => setIncomeAffectsBudget(e.target.checked)}
                  className="accent-emerald-500 w-4 h-4"
                />
                Also add this amount to my spending budget
              </label>
            )}

            <div className="flex items-center gap-2 overflow-x-auto pb-1">
              {[
                { label: 'Today', value: today },
                { label: 'Yesterday', value: yesterday },
                { label: '2 days ago', value: twoDaysAgo },
              ].map((d) => (
                <button
                  type="button"
                  key={d.value}
                  onClick={() => setEffectiveDate(d.value)}
                  className={`px-3 py-1.5 rounded-full text-xs font-medium shrink-0 ${
                    effectiveDate === d.value
                      ? 'bg-slate-200 text-slate-950'
                      : 'bg-slate-800 text-slate-300'
                  }`}
                >
                  {d.label}
                </button>
              ))}

              <button
                type="button"
                onClick={() => dateInputRef.current?.showPicker?.()}
                className={`px-3 py-1.5 rounded-full text-xs font-medium shrink-0 flex items-center gap-1.5 relative ${
                  isCustomDate
                    ? 'bg-slate-200 text-slate-950'
                    : 'bg-slate-800 text-slate-300'
                }`}
              >
                <Calendar className="w-3.5 h-3.5" />
                <span>
                  {isCustomDate ? formatDateBadge(effectiveDate) : 'Pick date'}
                </span>
                <input
                  ref={dateInputRef}
                  type="date"
                  value={effectiveDate}
                  min={activeCycle.startDate}
                  max={today}
                  onChange={(e) => {
                    if (e.target.value) setEffectiveDate(e.target.value);
                  }}
                  className="absolute inset-0 opacity-0 cursor-pointer"
                  aria-label="Pick past date"
                />
              </button>
            </div>

            <div className="flex gap-2 overflow-x-auto pb-1">
              {appSettings.tags.map((t) => (
                <button
                  type="button"
                  key={t}
                  onClick={() => setTag(tag === t ? '' : t)}
                  className={`px-3 py-1.5 rounded-full text-xs font-medium shrink-0 ${
                    tag === t
                      ? 'bg-emerald-500 text-slate-950'
                      : 'bg-slate-800 text-slate-300'
                  }`}
                >
                  {t}
                </button>
              ))}
            </div>

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setLogOpen(false)}
                className="flex-1 h-12 rounded-xl bg-slate-800 font-semibold"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-2 h-12 rounded-xl bg-emerald-500 text-slate-950 font-bold"
              >
                {editingTx ? 'Save Changes' : 'Save'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Two-Account Balance Sync Modal */}
      {syncOpen && !isReadOnly && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-5 z-50">
          <form
            onSubmit={handleSync}
            className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4"
          >
            <h2 className="text-lg font-bold">Sync Actual Balances</h2>
            <p className="text-xs text-slate-400">
              Update what you actually have in your wallet and bank app right
              now.
            </p>
            <label className="block">
              <span className="text-xs text-slate-400">Wallet Cash (฿)</span>
              <input
                type="number"
                inputMode="decimal"
                value={syncCash}
                onChange={(e) => setSyncCash(e.target.value)}
                className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 p-3 text-lg tabular-nums"
              />
            </label>
            <label className="block">
              <span className="text-xs text-slate-400">
                Bank App Balance (฿)
              </span>
              <input
                type="number"
                inputMode="decimal"
                value={syncBank}
                onChange={(e) => setSyncBank(e.target.value)}
                className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 p-3 text-lg tabular-nums"
              />
            </label>
            <label className="flex items-start gap-2.5 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={syncDeductsBudget}
                onChange={(e) => setSyncDeductsBudget(e.target.checked)}
                className="accent-emerald-500 w-4 h-4 mt-0.5"
              />
              <span>
                Deduct missing cash/bank difference from my spending budget
                (recommended if you forgot to log purchases)
              </span>
            </label>
            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => setSyncOpen(false)}
                className="flex-1 h-12 rounded-xl bg-slate-800 font-semibold"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 h-12 rounded-xl bg-emerald-500 text-slate-950 font-bold"
              >
                Update
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}