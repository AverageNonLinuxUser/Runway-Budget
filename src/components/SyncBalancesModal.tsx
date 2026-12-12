import { useEffect, useState } from 'react';
import { type BudgetCycle } from '../db/schema';
import { syncActualBalances } from '../db/repository';

interface SyncBalancesModalProps {
  cycle: BudgetCycle;
  currentOnHand: number;
  currentBank: number;
  onClose: () => void;
  onNotify: (message: string) => void;
}

export function SyncBalancesModal({
  cycle,
  currentOnHand,
  currentBank,
  onClose,
  onNotify,
}: SyncBalancesModalProps) {
  const [syncCash, setSyncCash] = useState(String(Math.max(0, currentOnHand)));
  const [syncBank, setSyncBank] = useState(String(Math.max(0, currentBank)));
  const [syncDeductsBudget, setSyncDeductsBudget] = useState(true);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const handleSync = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedCash = Number(syncCash);
    const parsedBank = Number(syncBank);
    if (parsedCash < 0 || parsedBank < 0) {
      onNotify('Account balances cannot be negative');
      return;
    }
    try {
      await syncActualBalances(
        cycle,
        Math.max(0, parsedCash || 0),
        Math.max(0, parsedBank || 0),
        syncDeductsBudget
      );
      onClose();
      onNotify('Balances synced');
    } catch {
      onNotify('Unable to sync balances');
    }
  };

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center p-5 z-50"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="sync-modal-title"
        onSubmit={handleSync}
        className="w-full max-w-sm max-h-[90dvh] overflow-y-auto bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4"
      >
        <h2 id="sync-modal-title" className="text-lg font-bold">
          Sync Actual Balances
        </h2>
        <p className="text-xs text-slate-400">
          Update what you actually have in your wallet and bank app right now.
        </p>
        <label className="block">
          <span className="text-xs text-slate-400">Wallet Cash (฿)</span>
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step="any"
            value={syncCash}
            onChange={(e) => setSyncCash(e.target.value)}
            className="mt-1 w-full rounded-xl bg-slate-950 border border-slate-800 p-3 text-lg tabular-nums"
          />
        </label>
        <label className="block">
          <span className="text-xs text-slate-400">Bank App Balance (฿)</span>
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step="any"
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
            onClick={onClose}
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
  );
}
