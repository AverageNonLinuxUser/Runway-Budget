import { useEffect, useRef, useState } from 'react';
import {
  Download,
  Upload,
  Plus,
  X,
  RotateCcw,
  Check,
  ShieldCheck,
  HardDrive,
  AlertTriangle,
  Trash2,
  Eye,
  EyeOff,
  ScanLine,
} from 'lucide-react';
import {
  type Account,
  type AppSettings,
  type BudgetCycle,
  DEFAULT_TAGS,
} from '../db/schema';
import {
  clearCycleTransactions,
  exportBackupJSON,
  factoryResetAllData,
  importBackupJSON,
  saveSettings,
  startNewCycle,
  updateCycleConfig,
} from '../db/repository';
import {
  getLocalDateString,
  offsetIsoDate,
  roundCurrency,
} from '../logic/allowance';

const MAX_IMPORT_BYTES = 10 * 1024 * 1024; // 10 MB safety ceiling
import {
  clearMistralApiKey,
  getMistralApiKey,
  getMistralModel,
  isValidMistralModel,
  MISTRAL_MODEL_PRESETS,
  setMistralApiKey,
  setMistralModel,
} from '../logic/receiptScan';

interface ConfigsViewProps {
  cycle: BudgetCycle;
  currentOnHand: number;
  currentBank: number;
  settings: AppSettings;
  today?: string;
  onNotify: (message: string) => void;
}

export function ConfigsView({
  cycle,
  currentOnHand,
  currentBank,
  settings,
  today = getLocalDateString(),
  onNotify,
}: ConfigsViewProps) {
  const [confirmAction, setConfirmAction] = useState<
    'clear_txs' | 'factory_reset' | null
  >(null);

  useEffect(() => {
    if (!confirmAction) return;
    const timer = window.setTimeout(() => setConfirmAction(null), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmAction]);

  // Active Cycle Form (re-initialized cleanly via parent key when cycle changes)
  const [totalBudget, setTotalBudget] = useState(
    String(
      cycle.totalBudget ??
        roundCurrency(cycle.initialOnHand + cycle.initialBank)
    )
  );
  const [startDate, setStartDate] = useState(cycle.startDate);
  const [endDate, setEndDate] = useState(cycle.endDate);
  const [bufferPercent, setBufferPercent] = useState(cycle.bufferPercent);

  // New Cycle Modal
  const [newCycleOpen, setNewCycleOpen] = useState(false);
  const [newBudget, setNewBudget] = useState('3000');
  const [newStartDate, setNewStartDate] = useState(today);
  const [newEndDate, setNewEndDate] = useState(() => offsetIsoDate(today, 14));
  const [carryOverBalances, setCarryOverBalances] = useState(true);
  const [newCash, setNewCash] = useState(String(Math.max(0, currentOnHand)));
  const [newBank, setNewBank] = useState(String(Math.max(0, currentBank)));
  const [savingCycle, setSavingCycle] = useState(false);
  const [startingCycle, setStartingCycle] = useState(false);

  // Preferences Form (derived directly from live Dexie settings)
  const tags = settings.tags;
  const defaultAccount = settings.defaultAccount;
  const [newTagInput, setNewTagInput] = useState('');

  // Backup & Storage State
  const [isPersisted, setIsPersisted] = useState<boolean | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Receipt Scanner (Mistral BYOK - localStorage only, excluded from JSON backup)
  const [mistralKeyInput, setMistralKeyInput] = useState(() => getMistralApiKey());
  const [showMistralKey, setShowMistralKey] = useState(false);
  const [mistralModelInput, setMistralModelInput] = useState(() =>
    getMistralModel()
  );
  const [hasSavedKey, setHasSavedKey] = useState(() =>
    Boolean(getMistralApiKey())
  );

  const handleSaveMistralConfig = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedModel = mistralModelInput.trim();
    if (!isValidMistralModel(cleanedModel)) {
      onNotify('Invalid Mistral model ID');
      return;
    }
    setMistralApiKey(mistralKeyInput);
    setMistralModel(cleanedModel);
    const trimmedKey = mistralKeyInput.trim();
    setMistralKeyInput(trimmedKey);
    setMistralModelInput(cleanedModel);
    setHasSavedKey(Boolean(trimmedKey));
    onNotify('Receipt scanner settings saved');
  };

  const handleClearMistralKey = () => {
    clearMistralApiKey();
    setMistralKeyInput('');
    setHasSavedKey(false);
    onNotify('Mistral API key cleared');
  };

  useEffect(() => {
    if (!newCycleOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setNewCycleOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [newCycleOpen]);

  useEffect(() => {
    if (navigator.storage?.persisted) {
      navigator.storage
        .persisted()
        .then(setIsPersisted)
        .catch(() => setIsPersisted(false));
    }
  }, []);

  const handleClearTransactions = async () => {
    if (confirmAction !== 'clear_txs') {
      setConfirmAction('clear_txs');
      return;
    }
    try {
      await clearCycleTransactions(cycle);
      setConfirmAction(null);
      onNotify('Current cycle transactions cleared');
    } catch {
      onNotify('Unable to clear transactions');
    }
  };

  const handleFactoryReset = async () => {
    if (confirmAction !== 'factory_reset') {
      setConfirmAction('factory_reset');
      return;
    }
    try {
      await factoryResetAllData();
      setConfirmAction(null);
    } catch {
      onNotify('Unable to reset data');
    }
  };

  const handleSaveCycle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingCycle) return;
    setSavingCycle(true);
    try {
      const parsedBudget = Math.max(0, roundCurrency(Number(totalBudget) || 0));
      await updateCycleConfig(cycle.id, {
        totalBudget: parsedBudget,
        startDate,
        endDate,
        bufferPercent,
      });
      onNotify('Cycle settings updated');
    } catch {
      onNotify('Unable to update cycle settings');
    } finally {
      setSavingCycle(false);
    }
  };

  const handleAddTag = async () => {
    const cleaned = newTagInput.replace(/\s+/g, ' ').trim();
    if (
      !cleaned ||
      tags.some((t) => t.toLowerCase() === cleaned.toLowerCase())
    ) {
      return;
    }
    try {
      const updated = [...tags, cleaned];
      setNewTagInput('');
      await saveSettings(updated, defaultAccount);
    } catch {
      onNotify('Unable to save tag');
    }
  };

  const handleRemoveTag = async (target: string) => {
    try {
      const updated = tags.filter((t) => t !== target);
      const finalTags = updated.length > 0 ? updated : DEFAULT_TAGS;
      await saveSettings(finalTags, defaultAccount);
    } catch {
      onNotify('Unable to update tags');
    }
  };

  const handleDefaultAccountChange = async (acc: Account) => {
    try {
      await saveSettings(tags, acc);
      onNotify(
        `Default set to ${acc === 'on_hand' ? 'On-Hand Cash' : 'Bank'}`
      );
    } catch {
      onNotify('Unable to save preference');
    }
  };

  const handleExport = async () => {
    try {
      const json = await exportBackupJSON();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `runway-backup-${today}.json`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify('Backup exported');
    } catch {
      onNotify('Unable to export backup');
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > MAX_IMPORT_BYTES) {
        onNotify('Backup file exceeds 10 MB limit');
        return;
      }
      const text = await file.text();
      await importBackupJSON(text);
      onNotify('Backup restored');
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : 'Invalid backup file'
      );
    } finally {
      e.target.value = '';
    }
  };

  const handleCreateNewCycle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (startingCycle) return;
    setStartingCycle(true);
    try {
      const safeNewStart = newStartDate > today ? today : newStartDate;
      const safeNewEnd = newEndDate < safeNewStart ? safeNewStart : newEndDate;
      await startNewCycle(cycle, {
        totalBudget: Math.max(0, roundCurrency(Number(newBudget) || 0)),
        startDate: safeNewStart,
        endDate: safeNewEnd,
        initialOnHand: carryOverBalances
          ? Math.max(0, currentOnHand)
          : Math.max(0, Number(newCash) || 0),
        initialBank: carryOverBalances
          ? Math.max(0, currentBank)
          : Math.max(0, Number(newBank) || 0),
        bufferPercent,
      });
      setNewCycleOpen(false);
      onNotify('Started new budget cycle');
    } catch {
      onNotify('Unable to start new cycle');
    } finally {
      setStartingCycle(false);
    }
  };

  const maxEditableStartDate = today;
  const minEditableEndDate = startDate;
  const previewBufferReserve = roundCurrency(
    Math.max(0, Number(totalBudget) || 0) * (bufferPercent / 100)
  );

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
              setNewCash(String(Math.max(0, currentOnHand)));
              setNewBank(String(Math.max(0, currentBank)));
              setNewStartDate(today);
              setNewEndDate(offsetIsoDate(today, 14));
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
            min={0}
            step="any"
            value={totalBudget}
            onChange={(e) => setTotalBudget(e.target.value)}
            className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-base tabular-nums"
          />
          <span className="text-[11px] text-slate-500 mt-1 block">
            Independent of your On-Hand Cash and Bank Account balances.
          </span>
        </label>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block">
            <span className="text-xs text-slate-400">Start Date</span>
            <input
              type="date"
              value={startDate}
              max={maxEditableStartDate}
              onChange={(e) => {
                const next = e.target.value;
                if (!next) return;
                setStartDate(next);
                if (next > endDate) {
                  setEndDate(next);
                }
              }}
              className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-base"
            />
          </label>
          <label className="block">
            <span className="text-xs text-slate-400">Deadline Date</span>
            <input
              type="date"
              value={endDate}
              min={minEditableEndDate}
              onChange={(e) => {
                if (e.target.value) setEndDate(e.target.value);
              }}
              className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-base"
            />
          </label>
        </div>

        <div>
          <div className="flex justify-between text-xs mb-1">
            <span className="text-slate-400">Safety Buffer Reserve</span>
            <span className="font-semibold text-emerald-400 tabular-nums">
              {bufferPercent}%
              {bufferPercent > 0
                ? ` (฿${previewBufferReserve.toLocaleString()})`
                : ''}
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
          disabled={savingCycle}
          className="btn-press w-full py-2.5 rounded-xl bg-emerald-500 text-slate-950 font-semibold text-sm flex items-center justify-center gap-1.5 disabled:opacity-50"
        >
          <Check className="w-4 h-4" />
          {savingCycle ? 'Saving...' : 'Save Cycle Changes'}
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
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddTag();
                }
              }}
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

      {/* 3. Receipt Scanner (Mistral BYOK) */}
      <form
        onSubmit={handleSaveMistralConfig}
        className="rounded-2xl bg-slate-900 border border-slate-800 p-5 space-y-3"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <ScanLine className="w-3.5 h-3.5" /> Receipt Scanner
          </h2>
          {hasSavedKey && (
            <span className="text-[11px] text-emerald-400 font-medium">
              Key saved
            </span>
          )}
        </div>

        <label className="block">
          <span className="text-xs text-slate-400">Mistral API Key</span>
          <div className="mt-1 flex gap-2">
            <div className="relative flex-1">
              <input
                type={showMistralKey ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                placeholder="Paste your Mistral key"
                value={mistralKeyInput}
                onChange={(e) => setMistralKeyInput(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-slate-800 pl-3 pr-9 py-2 text-xs font-mono"
              />
              <button
                type="button"
                onClick={() => setShowMistralKey((v) => !v)}
                aria-label={showMistralKey ? 'Hide key' : 'Show key'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
              >
                {showMistralKey ? (
                  <EyeOff className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
            {hasSavedKey && (
              <button
                type="button"
                onClick={handleClearMistralKey}
                className="px-3 rounded-xl bg-slate-950 border border-slate-800 text-xs font-semibold text-rose-300"
              >
                Clear
              </button>
            )}
          </div>
          <span className="text-[11px] text-slate-500 mt-1 block">
            Stored on this device only. Excluded from JSON backups.
          </span>
        </label>

        <div className="space-y-2">
          <span className="text-xs text-slate-400 block">Vision Model</span>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {MISTRAL_MODEL_PRESETS.map((preset) => (
              <button
                type="button"
                key={preset.id}
                onClick={() => setMistralModelInput(preset.id)}
                className={`btn-press p-2 rounded-xl border text-left ${
                  mistralModelInput.trim() === preset.id
                    ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300'
                    : 'bg-slate-950 border-slate-800 text-slate-300'
                }`}
              >
                <span className="text-[11px] font-semibold block truncate">
                  {preset.label}
                </span>
                <span className="text-[10px] text-slate-400 block truncate">
                  {preset.note}
                </span>
              </button>
            ))}
          </div>
          <input
            type="text"
            aria-label="Custom Mistral model ID"
            placeholder="Or enter custom model ID"
            value={mistralModelInput}
            onChange={(e) => setMistralModelInput(e.target.value)}
            maxLength={64}
            className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs font-mono"
          />
        </div>

        <button
          type="submit"
          className="w-full py-2.5 rounded-xl bg-emerald-500 text-slate-950 font-semibold text-sm flex items-center justify-center gap-1.5"
        >
          <Check className="w-4 h-4" /> Save Scanner Settings
        </button>
      </form>

      {/* 4. Local Backup & Restore */}
      <section className="rounded-2xl bg-slate-900 border border-slate-800 p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs uppercase tracking-wider text-slate-400">
            Data & Backup
          </h2>
          {isPersisted !== null && (
            <span
              className={`inline-flex items-center gap-1 text-[11px] ${
                isPersisted ? 'text-emerald-400' : 'text-slate-400'
              }`}
            >
              {isPersisted ? (
                <>
                  <ShieldCheck className="w-3.5 h-3.5" />
                  Storage Protected
                </>
              ) : (
                <>
                  <HardDrive className="w-3.5 h-3.5" />
                  Local Storage (Unpinned)
                </>
              )}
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
        <div
          className="animate-backdrop-in fixed inset-0 bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-5 z-50"
          onClick={(e) => {
            if (e.target === e.currentTarget) setNewCycleOpen(false);
          }}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-cycle-modal-title"
            onSubmit={handleCreateNewCycle}
            className="animate-modal-pop w-full max-w-sm max-h-[90dvh] overflow-y-auto bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4 shadow-2xl"
          >
            <h3 id="new-cycle-modal-title" className="text-lg font-bold">
              Start New Cycle
            </h3>
            <label className="block">
              <span className="text-xs text-slate-400">
                New Spending Budget (฿)
              </span>
              <input
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                value={newBudget}
                onChange={(e) => setNewBudget(e.target.value)}
                className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 p-3 text-base tabular-nums"
              />
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <label className="block">
                <span className="text-xs text-slate-400">Start Date</span>
                <input
                  type="date"
                  value={newStartDate}
                  max={today}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (!next) return;
                    setNewStartDate(next);
                    if (next > newEndDate) {
                      setNewEndDate(next);
                    }
                  }}
                  className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 p-3 text-base"
                />
              </label>
              <label className="block">
                <span className="text-xs text-slate-400">
                  New Deadline Date
                </span>
                <input
                  type="date"
                  value={newEndDate}
                  min={newStartDate}
                  onChange={(e) => {
                    if (e.target.value) setNewEndDate(e.target.value);
                  }}
                  className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 p-3 text-base"
                />
              </label>
            </div>

            <label className="flex items-center gap-2.5 text-xs text-slate-300 pt-1">
              <input
                type="checkbox"
                checked={carryOverBalances}
                onChange={(e) => setCarryOverBalances(e.target.checked)}
                className="accent-emerald-500 w-4 h-4"
              />
              Carry over current Cash (฿{currentOnHand.toLocaleString()}) & Bank
              (฿{currentBank.toLocaleString()})
            </label>

            {!carryOverBalances && (
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="text-[11px] text-slate-400">Cash (฿)</span>
                  <input
                    type="number"
                    inputMode="decimal"
                    min={0}
                    step="any"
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
                    min={0}
                    step="any"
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
                className="btn-press flex-1 h-11 rounded-xl bg-slate-800 font-semibold text-sm"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={startingCycle}
                className="btn-press flex-1 h-11 rounded-xl bg-emerald-500 text-slate-950 font-bold text-sm disabled:opacity-50"
              >
                {startingCycle ? 'Starting...' : 'Start Cycle'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
