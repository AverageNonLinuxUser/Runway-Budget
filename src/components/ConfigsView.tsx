import { useEffect, useRef, useState } from 'react';
import {
  Download,
  Upload,
  Plus,
  X,
  RotateCcw,
  Check,
  ShieldCheck,
} from 'lucide-react';
import {
  type Account,
  type AppSettings,
  type BudgetCycle,
  DEFAULT_TAGS,
} from '../db/schema';
import {
  exportBackupJSON,
  importBackupJSON,
  saveSettings,
  startNewCycle,
  updateCycleConfig,
} from '../db/repository';
import { getLocalDateString } from '../logic/allowance';
import { AlertTriangle, Trash2 } from 'lucide-react';
import {
  clearCycleTransactions,
  factoryResetAllData,
} from '../db/repository';


interface ConfigsViewProps {
  cycle: BudgetCycle;
  currentOnHand: number;
  currentBank: number;
  settings: AppSettings;
  onNotify: (message: string) => void;
}

export function ConfigsView({
  cycle,
  currentOnHand,
  currentBank,
  settings,
  onNotify,
}: ConfigsViewProps) {
const [confirmAction, setConfirmAction] = useState<
  'clear_txs' | 'factory_reset' | null
>(null);

useEffect(() => {
  if (!confirmAction) return;
  const timer = setTimeout(() => setConfirmAction(null), 4000);
  return () => clearTimeout(timer);
}, [confirmAction]);

const handleClearTransactions = async () => {
  if (confirmAction !== 'clear_txs') {
    setConfirmAction('clear_txs');
    return;
  }
  await clearCycleTransactions(cycle);
  setConfirmAction(null);
  onNotify('Current cycle transactions cleared');
};

const handleFactoryReset = async () => {
  if (confirmAction !== 'factory_reset') {
    setConfirmAction('factory_reset');
    return;
  }
  await factoryResetAllData();
  setConfirmAction(null);
};
  const today = getLocalDateString();

  // Active Cycle Form
  const [totalBudget, setTotalBudget] = useState(
    String(cycle.totalBudget ?? cycle.initialOnHand + cycle.initialBank)
  );
  const [endDate, setEndDate] = useState(cycle.endDate);
  const [bufferPercent, setBufferPercent] = useState(cycle.bufferPercent);

  // New Cycle Modal
  const [newCycleOpen, setNewCycleOpen] = useState(false);
  const [newBudget, setNewBudget] = useState('3000');
  const [newEndDate, setNewEndDate] = useState(getLocalDateString(14));
  const [carryOverBalances, setCarryOverBalances] = useState(true);
  const [newCash, setNewCash] = useState(String(currentOnHand));
  const [newBank, setNewBank] = useState(String(currentBank));

  // Preferences Form
  const [tags, setTags] = useState<string[]>(settings.tags);
  const [newTagInput, setNewTagInput] = useState('');
  const [defaultAccount, setDefaultAccount] = useState<Account>(
    settings.defaultAccount
  );

  // Backup & Storage State
  const [isPersisted, setIsPersisted] = useState<boolean | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setTotalBudget(
      String(cycle.totalBudget ?? cycle.initialOnHand + cycle.initialBank)
    );
    setEndDate(cycle.endDate);
    setBufferPercent(cycle.bufferPercent);
  }, [cycle]);

  useEffect(() => {
    setTags(settings.tags);
    setDefaultAccount(settings.defaultAccount);
  }, [settings]);

  useEffect(() => {
    navigator.storage?.persisted?.().then(setIsPersisted);
  }, []);

  const handleSaveCycle = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedBudget = Math.max(0, Number(totalBudget) || 0);
    await updateCycleConfig(cycle.id, {
      totalBudget: parsedBudget,
      endDate,
      bufferPercent,
    });
    onNotify('Cycle settings updated');
  };

  const handleAddTag = async () => {
    const cleaned = newTagInput.trim();
    if (!cleaned || tags.includes(cleaned)) return;
    const updated = [...tags, cleaned];
    setTags(updated);
    setNewTagInput('');
    await saveSettings(updated, defaultAccount);
  };

  const handleRemoveTag = async (target: string) => {
    const updated = tags.filter((t) => t !== target);
    const finalTags = updated.length > 0 ? updated : DEFAULT_TAGS;
    setTags(finalTags);
    await saveSettings(finalTags, defaultAccount);
  };

  const handleDefaultAccountChange = async (acc: Account) => {
    setDefaultAccount(acc);
    await saveSettings(tags, acc);
    onNotify(`Default set to ${acc === 'on_hand' ? 'On-Hand Cash' : 'Bank'}`);
  };

  const handleExport = async () => {
    const json = await exportBackupJSON();
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `runway-backup-${today}.json`;
    a.click();
    URL.revokeObjectURL(url);
    onNotify('Backup exported');
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      await importBackupJSON(text);
      onNotify('Backup restored');
    } catch {
      onNotify('Invalid backup file');
    } finally {
      e.target.value = '';
    }
  };

  const handleCreateNewCycle = async (e: React.FormEvent) => {
    e.preventDefault();
    await startNewCycle(cycle, {
      totalBudget: Math.max(0, Number(newBudget) || 0),
      endDate: newEndDate,
      initialOnHand: carryOverBalances ? currentOnHand : Number(newCash) || 0,
      initialBank: carryOverBalances ? currentBank : Number(newBank) || 0,
      bufferPercent,
    });
    setNewCycleOpen(false);
    onNotify('Started new budget cycle');
  };

  return (
    <div className="space-y-5">
      {/* 1. Active Cycle Settings */}
      <form
        onSubmit={handleSaveCycle}
        className="rounded-2xl bg-slate-900 border border-slate-800 p-5 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-xs uppercase tracking-wider text-slate-400">
            Active Cycle
          </h2>
          <button
            type="button"
            onClick={() => {
              setNewCash(String(currentOnHand));
              setNewBank(String(currentBank));
              setNewCycleOpen(true);
            }}
            className="text-xs font-semibold text-emerald-400 flex items-center gap-1"
          >
            <RotateCcw className="w-3.5 h-3.5" /> New Cycle
          </button>
        </div>

        <label className="block">
          <span className="text-xs text-slate-400">
            Cycle Spending Budget (฿)
          </span>
          <input
            type="number"
            inputMode="decimal"
            value={totalBudget}
            onChange={(e) => setTotalBudget(e.target.value)}
            className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-base tabular-nums"
          />
          <span className="text-[11px] text-slate-500 mt-1 block">
            Independent of your On-Hand Cash and Bank Account balances.
          </span>
        </label>

        <label className="block">
          <span className="text-xs text-slate-400">Deadline Date</span>
          <input
            type="date"
            value={endDate}
            min={today}
            onChange={(e) => setEndDate(e.target.value)}
            className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-base"
          />
        </label>

        <div>
          <div className="flex justify-between text-xs mb-1">
            <span className="text-slate-400">Safety Buffer Reserve</span>
            <span className="font-semibold text-emerald-400">
              {bufferPercent}%
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={20}
            step={5}
            value={bufferPercent}
            onChange={(e) => setBufferPercent(Number(e.target.value))}
            className="w-full accent-emerald-500"
          />
        </div>

        <button
          type="submit"
          className="w-full py-2.5 rounded-xl bg-emerald-500 text-slate-950 font-semibold text-sm flex items-center justify-center gap-1.5"
        >
          <Check className="w-4 h-4" /> Save Cycle Changes
        </button>
      </form>

      {/* 2. Logging Preferences */}
      <section className="rounded-2xl bg-slate-900 border border-slate-800 p-5 space-y-4">
        <h2 className="text-xs uppercase tracking-wider text-slate-400">
          Logging Preferences
        </h2>

        <div>
          <span className="text-xs text-slate-400 block mb-2">
            Default Payment Account
          </span>
          <div className="grid grid-cols-2 gap-2">
            {(['on_hand', 'bank'] as Account[]).map((acc) => (
              <button
                type="button"
                key={acc}
                onClick={() => handleDefaultAccountChange(acc)}
                className={`py-2.5 rounded-xl text-xs font-semibold border ${
                  defaultAccount === acc
                    ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300'
                    : 'bg-slate-950 border-slate-800 text-slate-400'
                }`}
              >
                {acc === 'on_hand' ? 'On-Hand Cash' : 'Bank Account'}
              </button>
            ))}
          </div>
        </div>

        <div>
          <span className="text-xs text-slate-400 block mb-2">
            Quick Category Chips
          </span>
          <div className="flex flex-wrap gap-2 mb-3">
            {tags.map((t) => (
              <span
                key={t}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-800 text-xs text-slate-200"
              >
                {t}
                <button
                  type="button"
                  onClick={() => handleRemoveTag(t)}
                  className="text-slate-400 hover:text-rose-400"
                  aria-label={`Remove ${t}`}
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              placeholder="New tag (e.g., BTS, 7-Eleven)"
              value={newTagInput}
              onChange={(e) => setNewTagInput(e.target.value)}
              maxLength={20}
              className="flex-1 rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs"
            />
            <button
              type="button"
              onClick={handleAddTag}
              className="px-3.5 py-2 rounded-xl bg-slate-800 text-xs font-semibold flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> Add
            </button>
          </div>
        </div>
      </section>

      {/* 3. Local Backup & Restore */}
      <section className="rounded-2xl bg-slate-900 border border-slate-800 p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs uppercase tracking-wider text-slate-400">
            Data & Backup
          </h2>
          {isPersisted !== null && (
            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-400">
              <ShieldCheck className="w-3.5 h-3.5" />
              {isPersisted ? 'Storage Protected' : 'Local Storage'}
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={handleExport}
            className="py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-semibold flex items-center justify-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5 text-emerald-400" /> Export JSON
          </button>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-semibold flex items-center justify-center gap-1.5"
          >
            <Upload className="w-3.5 h-3.5 text-slate-300" /> Import JSON
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="application/json"
            onChange={handleImportFile}
            className="hidden"
          />
        </div>
      </section>
        {/* 4. Danger Zone (Two-Step Protected) */}
        <section className="rounded-2xl bg-slate-900 border border-rose-500/30 p-5 space-y-3">
        <div className="flex items-center gap-1.5 text-rose-400">
            <AlertTriangle className="w-4 h-4" />
            <h2 className="text-xs uppercase tracking-wider font-semibold">
            Danger Zone
            </h2>
        </div>
        <p className="text-[11px] text-slate-400">
            Destructive actions require two taps to confirm. Export a JSON backup
            first if you want to keep a copy.
        </p>

        <div className="space-y-2 pt-1">
            <button
            type="button"
            onClick={handleClearTransactions}
            className={`w-full py-2.5 px-3.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 border transition ${
                confirmAction === 'clear_txs'
                ? 'bg-rose-500 border-rose-500 text-white'
                : 'bg-slate-950 border-rose-500/30 text-rose-300'
            }`}
            >
            <RotateCcw className="w-3.5 h-3.5" />
            {confirmAction === 'clear_txs'
                ? 'Tap again to clear all transactions'
                : 'Clear Current Cycle Transactions'}
            </button>

            <button
            type="button"
            onClick={handleFactoryReset}
            className={`w-full py-2.5 px-3.5 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 border transition ${
                confirmAction === 'factory_reset'
                ? 'bg-rose-600 border-rose-600 text-white'
                : 'bg-slate-950 border-rose-500/30 text-rose-300'
            }`}
            >
            <Trash2 className="w-3.5 h-3.5" />
            {confirmAction === 'factory_reset'
                ? 'Tap again to wipe everything'
                : 'Factory Reset All Data'}
            </button>
        </div>
        </section>
      {/* New Cycle Modal */}
      {newCycleOpen && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-5 z-50">
          <form
            onSubmit={handleCreateNewCycle}
            className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4"
          >
            <h3 className="text-lg font-bold">Start New Cycle</h3>
            <label className="block">
              <span className="text-xs text-slate-400">
                New Spending Budget (฿)
              </span>
              <input
                type="number"
                inputMode="decimal"
                value={newBudget}
                onChange={(e) => setNewBudget(e.target.value)}
                className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 p-3 text-base tabular-nums"
              />
            </label>
            <label className="block">
              <span className="text-xs text-slate-400">New Deadline Date</span>
              <input
                type="date"
                value={newEndDate}
                min={today}
                onChange={(e) => setNewEndDate(e.target.value)}
                className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 p-3 text-base"
              />
            </label>

            <label className="flex items-center gap-2.5 text-xs text-slate-300 pt-1">
              <input
                type="checkbox"
                checked={carryOverBalances}
                onChange={(e) => setCarryOverBalances(e.target.checked)}
                className="accent-emerald-500 w-4 h-4"
              />
              Carry over current Cash (฿{currentOnHand}) & Bank (฿{currentBank})
            </label>

            {!carryOverBalances && (
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="text-[11px] text-slate-400">Cash (฿)</span>
                  <input
                    type="number"
                    inputMode="decimal"
                    value={newCash}
                    onChange={(e) => setNewCash(e.target.value)}
                    className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 p-2.5 text-sm"
                  />
                </label>
                <label className="block">
                  <span className="text-[11px] text-slate-400">Bank (฿)</span>
                  <input
                    type="number"
                    inputMode="decimal"
                    value={newBank}
                    onChange={(e) => setNewBank(e.target.value)}
                    className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 p-2.5 text-sm"
                  />
                </label>
              </div>
            )}

            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={() => setNewCycleOpen(false)}
                className="flex-1 h-11 rounded-xl bg-slate-800 font-semibold text-sm"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-1 h-11 rounded-xl bg-emerald-500 text-slate-950 font-bold text-sm"
              >
                Start Cycle
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}