import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  BarChart3,
  Camera,
  Plus,
  RefreshCw,
  Settings,
  Undo2,
  Wallet,
  X,
} from 'lucide-react';
import {
  db,
  DEFAULT_TAGS,
  requestPersistence,
  type Account,
  type AppSettings,
  type Transaction,
} from './db/schema';
import {
  refreshTodaySnapshot,
  resolveSyncDiscrepancy,
} from './db/repository';
import {
  computeBalances,
  deriveSyncDiscrepancyGroups,
  getLocalDateString,
} from './logic/allowance';
import { AttributeDiscrepancyModal } from './components/AttributeDiscrepancyModal';
import { CockpitView } from './components/CockpitView';
import { OnboardingView } from './components/OnboardingView';
import { SyncBalancesModal } from './components/SyncBalancesModal';
import { TransactionModal } from './components/TransactionModal';

const loadStatsView = () => import('./components/StatsView');
const loadConfigsView = () => import('./components/ConfigsView');
const loadScanReceiptsView = () => import('./components/ScanReceiptsView');

const StatsView = lazy(() =>
  loadStatsView().then((m) => ({ default: m.StatsView }))
);
const ConfigsView = lazy(() =>
  loadConfigsView().then((m) => ({ default: m.ConfigsView }))
);
const ScanReceiptsView = lazy(() =>
  loadScanReceiptsView().then((m) => ({ default: m.ScanReceiptsView }))
);

function getShortcutParams(): { open: boolean; account?: Account } {
  if (typeof window === 'undefined') return { open: false };
  const params = new URLSearchParams(window.location.search);
  if (params.get('action') !== 'log') return { open: false };
  const acc = params.get('account');
  return {
    open: true,
    account: acc === 'on_hand' || acc === 'bank' ? acc : undefined,
  };
}

export default function App() {
  const [initialShortcut] = useState(getShortcutParams);
  const [today, setToday] = useState(() => getLocalDateString());

  // Automatic midnight rollover + foreground wakeup check
  useEffect(() => {
    const syncClock = () => {
      const current = getLocalDateString();
      setToday((prev) => (prev !== current ? current : prev));
    };

    const now = new Date();
    const nextMidnight = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1,
      0,
      0,
      0,
      50
    );
    const msUntilMidnight = Math.max(250, nextMidnight.getTime() - now.getTime());
    const midnightTimer = window.setTimeout(syncClock, msUntilMidnight);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        syncClock();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', syncClock);

    return () => {
      window.clearTimeout(midnightTimer);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', syncClock);
    };
  }, [today]);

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

  const todaySnapshot = useLiveQuery(
    () => db.dailySnapshots.get(today).then((s) => s ?? null),
    [today]
  );

  // Navigation & Modals
  const [activeTab, setActiveTab] = useState<
    'cockpit' | 'stats' | 'configs' | 'scan'
  >('cockpit');
  const [previousTab, setPreviousTab] = useState<
    'cockpit' | 'stats' | 'configs'
  >('cockpit');
  const openScanPage = () => {
    if (activeTab !== 'scan') {
      setPreviousTab(activeTab);
    }
    setActiveTab('scan');
  };
  const [logOpen, setLogOpen] = useState(initialShortcut.open);
  const [modalSessionKey, setModalSessionKey] = useState(0);
  const [editingTx, setEditingTx] = useState<Transaction | null>(null);
  const [presetAccount, setPresetAccount] = useState<Account | undefined>(
    initialShortcut.account
  );
  const [syncOpen, setSyncOpen] = useState(false);
  const [attributingGroupId, setAttributingGroupId] = useState<string | null>(
    null
  );

  const [toastBanner, setToastBanner] = useState<{
    id: number;
    label: string;
    undo?: () => Promise<void>;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const toastIdRef = useRef(0);
  const undoBusyRef = useRef(false);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToastBanner(null);
  }, []);

  const showToast = useCallback((label: string, undo?: () => Promise<void>) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    const nextId = ++toastIdRef.current;
    undoBusyRef.current = false;
    setToastBanner({ id: nextId, label, undo });
    toastTimerRef.current = window.setTimeout(() => {
      setToastBanner((curr) => (curr?.id === nextId ? null : curr));
      toastTimerRef.current = null;
    }, 5000);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    requestPersistence();
    if (initialShortcut.open) {
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [initialShortcut.open]);

  // Idle warm-up preload for secondary views so first paint stays fast and tab switches stay instant
  useEffect(() => {
    if (!activeCycle) return;
    const warmUp = () => {
      void loadStatsView();
      void loadConfigsView();
      void loadScanReceiptsView();
    };
    const timer = window.setTimeout(() => {
      const idleWin = window as Window & {
        requestIdleCallback?: (cb: () => void) => number;
      };
      if (typeof idleWin.requestIdleCallback === 'function') {
        idleWin.requestIdleCallback(warmUp);
      } else {
        warmUp();
      }
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [activeCycle?.id, activeCycle]);

  useEffect(() => {
    if (
      activeCycle &&
      todaySnapshot !== undefined &&
      (todaySnapshot === null || todaySnapshot.cycleId !== activeCycle.id)
    ) {
      refreshTodaySnapshot(activeCycle);
    }
  }, [activeCycle, todaySnapshot, today]);

  const openNewLog = useCallback((accountOverride?: Account) => {
    const freshToday = getLocalDateString();
    setToday((prev) => (prev !== freshToday ? freshToday : prev));
    setEditingTx(null);
    setPresetAccount(accountOverride);
    setModalSessionKey((k) => k + 1);
    setLogOpen(true);
  }, []);

  const openEditLog = useCallback(
    (tx: Transaction) => {
      if (logOpen && editingTx?.id === tx.id) return;
      setEditingTx(tx);
      setPresetAccount(undefined);
      setModalSessionKey((k) => k + 1);
      setLogOpen(true);
    },
    [logOpen, editingTx?.id]
  );

  // Desktop quick-log keyboard shortcut: press "n" or "+" when idle
  useEffect(() => {
    if (!activeCycle || logOpen || syncOpen || attributingGroupId) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'n' || e.key === '+') {
        e.preventDefault();
        openNewLog();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeCycle, logOpen, syncOpen, attributingGroupId, openNewLog]);

  const toastElement = toastBanner && (
    <div className="fixed bottom-24 md:bottom-6 left-1/2 -translate-x-1/2 w-[90%] max-w-sm z-40 pointer-events-none">
      <div
        key={toastBanner.id}
        role="status"
        aria-live="polite"
        className="animate-toast-in pointer-events-auto relative overflow-hidden bg-slate-800/95 backdrop-blur border border-slate-700 rounded-xl px-4 py-3 flex items-center justify-between gap-2 shadow-xl"
      >
        <span className="text-sm text-slate-100 break-words leading-snug">
          {toastBanner.label}
        </span>
        <div className="flex items-center gap-2 shrink-0">
          {toastBanner.undo && (
            <button
              type="button"
              onClick={async () => {
                if (undoBusyRef.current) return;
                undoBusyRef.current = true;
                const undoFn = toastBanner.undo;
                dismissToast();
                try {
                  await undoFn?.();
                } catch (err) {
                  showToast(
                    err instanceof Error ? err.message : 'Unable to undo change'
                  );
                } finally {
                  undoBusyRef.current = false;
                }
              }}
              className="btn-press flex items-center gap-1 text-emerald-400 hover:text-emerald-300 font-semibold text-sm"
            >
              <Undo2 className="w-4 h-4" /> Undo
            </button>
          )}
          <button
            type="button"
            onClick={dismissToast}
            aria-label="Dismiss notification"
            className="btn-press p-0.5 text-slate-400 hover:text-slate-200"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
        <div className="animate-toast-bar absolute bottom-0 inset-x-0 h-0.5 bg-emerald-400/70" />
      </div>
    </div>
  );

  if (activeCycle === undefined || appSettings === undefined) return null;
  if (!activeCycle) {
    return (
      <>
        <OnboardingView today={today} onNotify={(msg) => showToast(msg)} />
        {toastElement}
      </>
    );
  }

  const txs = transactions ?? [];
  const balances = computeBalances(activeCycle, txs);
  const lockedAllowance = Math.max(0, todaySnapshot?.lockedAllowance ?? 0);
  const isPastDeadline = today > activeCycle.endDate;
  const activeAttributionGroup = attributingGroupId
    ? (deriveSyncDiscrepancyGroups(txs).find(
        (g) => g.syncGroupId === attributingGroupId
      ) ?? null)
    : null;

  const handleResolveSyncGroup = async (syncGroupId: string) => {
    try {
      const undo = await resolveSyncDiscrepancy(activeCycle, syncGroupId, true);
      showToast('Remainder kept as balance adjustment', undo);
    } catch {
      showToast('Unable to resolve discrepancy');
    }
  };

  const tabIndex =
    activeTab === 'cockpit'
      ? 0
      : activeTab === 'stats'
        ? 1
        : activeTab === 'configs'
          ? 2
          : -1;

  const suspenseFallback = (
    <div className="rounded-2xl bg-slate-900/60 border border-slate-800/80 h-48 animate-pulse" />
  );

  return (
    <div className="min-h-[100dvh] w-full bg-slate-950 text-slate-100 flex flex-col">
      {/* Extra bottom padding on mobile so nothing ever scrolls behind the bottom bar */}
      <main className="flex-1 w-full max-w-6xl mx-auto p-5 md:p-8 pb-36 md:pb-12 space-y-6">
        {/* Top Bar: 3-Tab Switcher with Sliding Pill + Desktop Action Buttons */}
        <header className="flex flex-wrap items-center justify-between gap-3">
          <nav className="relative flex-1 min-w-[240px] max-w-md grid grid-cols-3 bg-slate-900 border border-slate-800 p-1 rounded-2xl">
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute top-1 bottom-1 left-1 w-[calc((100%-0.5rem)/3)] rounded-xl bg-slate-800 transition-[transform,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                tabIndex < 0 ? 'opacity-0' : 'opacity-100'
              }`}
              style={{
                transform: `translateX(${Math.max(0, tabIndex) * 100}%)`,
              }}
            />
            <button
              type="button"
              onClick={() => setActiveTab('cockpit')}
              className={`btn-press relative z-10 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 ${
                activeTab === 'cockpit'
                  ? 'text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Wallet className="w-3.5 h-3.5" /> Cockpit
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('stats')}
              className={`btn-press relative z-10 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 ${
                activeTab === 'stats'
                  ? 'text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <BarChart3 className="w-3.5 h-3.5" /> Stats
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('configs')}
              className={`btn-press relative z-10 py-2 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 ${
                activeTab === 'configs'
                  ? 'text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Settings className="w-3.5 h-3.5" /> Configs
            </button>
          </nav>

          {/* Desktop-Only Top Actions */}
          <div className="hidden md:flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSyncOpen(true)}
              className="btn-press h-10 px-3.5 rounded-xl bg-slate-900 border border-slate-800 text-xs font-semibold flex items-center gap-1.5 text-slate-200 hover:border-slate-700"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Sync
            </button>
            <button
              type="button"
              onClick={openScanPage}
              className={`btn-press h-10 px-3.5 rounded-xl border text-xs font-semibold flex items-center gap-1.5 ${
                activeTab === 'scan'
                  ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300'
                  : 'bg-slate-900 border-slate-800 text-slate-200 hover:border-slate-700'
              }`}
              aria-label="Scan Receipts"
            >
              <Camera className="w-3.5 h-3.5" /> Scan
            </button>
            <button
              type="button"
              onClick={() => openNewLog()}
              title="Log entry (shortcut: N)"
              className="btn-press h-10 px-4 rounded-xl text-xs font-bold flex items-center gap-1.5 bg-emerald-500 text-slate-950 hover:bg-emerald-400"
            >
              <Plus className="w-4 h-4" /> Log
            </button>
          </div>
        </header>

        {/* Past Deadline Prompt */}
        {isPastDeadline && activeTab !== 'configs' && (
          <div className="animate-view-in rounded-xl bg-amber-500/10 border border-amber-500/25 px-4 py-2.5 flex items-center justify-between gap-3 text-xs text-amber-200">
            <span>
              Cycle deadline ({activeCycle.endDate}) has passed. Start a new
              cycle when ready.
            </span>
            <button
              type="button"
              onClick={() => setActiveTab('configs')}
              className="font-semibold text-amber-300 underline shrink-0"
            >
              Open Configs
            </button>
          </div>
        )}

        <div key={activeTab} className="animate-view-in">
          {activeTab === 'scan' ? (
            <Suspense fallback={suspenseFallback}>
              <ScanReceiptsView
                cycle={activeCycle}
                transactions={txs}
                settings={appSettings}
                today={today}
                onBack={() => setActiveTab(previousTab)}
                onOpenConfigs={() => setActiveTab('configs')}
                onSaved={() => setActiveTab('cockpit')}
                onNotify={showToast}
              />
            </Suspense>
          ) : activeTab === 'stats' ? (
            <Suspense fallback={suspenseFallback}>
              <StatsView
                cycle={activeCycle}
                transactions={txs}
                lockedAllowance={lockedAllowance}
                today={today}
              />
            </Suspense>
          ) : activeTab === 'configs' ? (
            <Suspense fallback={suspenseFallback}>
              <ConfigsView
                key={`${activeCycle.id}-${activeCycle.startDate}-${activeCycle.totalBudget}-${activeCycle.endDate}-${activeCycle.bufferPercent}`}
                cycle={activeCycle}
                currentOnHand={balances.onHand}
                currentBank={balances.bank}
                settings={appSettings}
                today={today}
                onNotify={(msg) => showToast(msg)}
              />
            </Suspense>
          ) : (
            <CockpitView
              key={activeCycle.id}
              cycle={activeCycle}
              transactions={txs}
              balances={balances}
              lockedAllowance={lockedAllowance}
              today={today}
              onOpenSync={() => setSyncOpen(true)}
              onEditTransaction={openEditLog}
              onAttributeSyncGroup={(gid) => setAttributingGroupId(gid)}
              onResolveSyncGroup={handleResolveSyncGroup}
            />
          )}
        </div>
      </main>

      {toastElement}

      {/* Mobile-Only Thumb-Zone Bottom Bar */}
      <footer className="md:hidden fixed bottom-0 inset-x-0 bg-slate-950/90 backdrop-blur border-t border-slate-800 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] pointer-events-none z-30">
        <div className="w-full max-w-md mx-auto flex gap-2.5 pointer-events-auto">
          <button
            type="button"
            onClick={() => setSyncOpen(true)}
            className="btn-press h-14 w-14 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-center text-slate-300 shrink-0"
            aria-label="Sync Accounts"
          >
            <RefreshCw className="w-5 h-5" />
          </button>
          <button
            type="button"
            onClick={openScanPage}
            className={`btn-press h-14 w-14 rounded-2xl border flex items-center justify-center shrink-0 ${
              activeTab === 'scan'
                ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300'
                : 'bg-slate-900 border-slate-800 text-slate-300'
            }`}
            aria-label="Scan Receipts"
          >
            <Camera className="w-5 h-5" />
          </button>
          <button
            type="button"
            onClick={() => openNewLog()}
            className="btn-press flex-1 h-14 rounded-2xl font-bold text-lg flex items-center justify-center gap-2 bg-emerald-500 text-slate-950"
          >
            <Plus className="w-6 h-6" /> Log
          </button>
        </div>
      </footer>

      {logOpen && (
        <TransactionModal
          key={modalSessionKey}
          cycle={activeCycle}
          transactions={txs}
          settings={appSettings}
          today={today}
          editingTx={editingTx}
          presetAccount={presetAccount}
          onClose={() => setLogOpen(false)}
          onNotify={showToast}
          onAttributeSyncGroup={(gid) => setAttributingGroupId(gid)}
        />
      )}

      {syncOpen && (
        <SyncBalancesModal
          cycle={activeCycle}
          currentOnHand={balances.onHand}
          currentBank={balances.bank}
          onClose={() => setSyncOpen(false)}
          onNotify={showToast}
        />
      )}

      {activeAttributionGroup && (
        <AttributeDiscrepancyModal
          key={activeAttributionGroup.syncGroupId}
          cycle={activeCycle}
          group={activeAttributionGroup}
          settings={appSettings}
          today={today}
          onClose={() => setAttributingGroupId(null)}
          onNotify={showToast}
        />
      )}
    </div>
  );
}
