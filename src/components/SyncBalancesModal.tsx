import { useEffect, useRef, useState } from 'react';
import { type BudgetCycle } from '../db/schema';
import { deleteSyncGroup, syncActualBalances } from '../db/repository';
import { MAX_SAFE_AMOUNT, roundCurrency } from '../logic/allowance';

interface SyncBalancesModalProps {
  cycle: BudgetCycle;
  currentOnHand: number;
  currentBank: number;
  onClose: () => void;
  onNotify: (message: string, undo?: () => Promise<void>) => void;
}

function formatSignedBaht(amount: number): string {
  if (amount === 0) return 'No change';
  const sign = amount < 0 ? '-' : '+';
  return `${sign}฿${Math.abs(amount).toLocaleString()}`;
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
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const parsedCash = Number(syncCash);
  const parsedBank = Number(syncBank);
  const hasNegativeInput = parsedCash < 0 || parsedBank < 0;
  const exceedsMaxAmount =
    parsedCash > MAX_SAFE_AMOUNT || parsedBank > MAX_SAFE_AMOUNT;
  const safeCash = Math.min(
    MAX_SAFE_AMOUNT,
    Math.max(0, roundCurrency(Number.isFinite(parsedCash) ? parsedCash : 0))
  );
  const safeBank = Math.min(
    MAX_SAFE_AMOUNT,
    Math.max(0, roundCurrency(Number.isFinite(parsedBank) ? parsedBank : 0))
  );
  const cashDiff = roundCurrency(safeCash - currentOnHand);
  const bankDiff = roundCurrency(safeBank - currentBank);
  const netDiff = roundCurrency(cashDiff + bankDiff);
  const netBudgetDeduction =
    syncDeductsBudget && netDiff < 0 ? Math.abs(netDiff) : 0;
  const hasDiscrepancy = cashDiff !== 0 || bankDiff !== 0;

  const handleSync = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    if (hasNegativeInput) {
      onNotify('Account balances cannot be negative');
      return;
    }
    if (exceedsMaxAmount) {
      onNotify('Balance exceeds maximum supported limit');
      return;
    }
    if (!hasDiscrepancy) {
      onClose();
      return;
    }
    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      const syncGroupId = await syncActualBalances(
        cycle,
        safeCash,
        safeBank,
        syncDeductsBudget
      );
      onClose();
      if (syncGroupId) {
        onNotify('Balances synced — attribute anytime', () =>
          deleteSyncGroup(cycle, syncGroupId)
        );
      } else {
        onNotify('Balances already in sync');
      }
    } catch {
      onNotify('Unable to sync balances');
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="animate-backdrop-in fixed inset-0 bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-5 z-50"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="sync-modal-title"
        onSubmit={handleSync}
        className="animate-modal-pop w-full max-w-sm max-h-[90dvh] overflow-y-auto bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-4 shadow-2xl"
      >
        <h2 id="sync-modal-title" className="text-lg font-bold">
          Sync Actual Balances
        </h2>
        <p className="text-xs text-slate-400">
          Update what you actually have in your wallet and bank app right now.
          Any discrepancy is saved so you can attribute it later.
        </p>
        <label className="block">
          <span className="text-xs text-slate-400">
            Wallet Cash (฿) • Tracked: ฿{currentOnHand.toLocaleString()}
          </span>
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
          <span className="text-xs text-slate-400">
            Bank App Balance (฿) • Tracked: ฿{currentBank.toLocaleString()}
          </span>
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

        {/* Live Discrepancy Preview */}
        <div className="rounded-xl bg-slate-950 border border-slate-800 p-3.5 space-y-1.5 text-xs">
          {!hasDiscrepancy ? (
            <p className="text-slate-400 text-center">
              Balances match your tracked amounts.
            </p>
          ) : (
            <>
              <div className="flex justify-between">
                <span className="text-slate-400">Cash discrepancy</span>
                <span
                  className={`font-semibold tabular-nums ${
                    cashDiff < 0
                      ? 'text-rose-300'
                      : cashDiff > 0
                        ? 'text-emerald-300'
                        : 'text-slate-500'
                  }`}
                >
                  {formatSignedBaht(cashDiff)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Bank discrepancy</span>
                <span
                  className={`font-semibold tabular-nums ${
                    bankDiff < 0
                      ? 'text-rose-300'
                      : bankDiff > 0
                        ? 'text-emerald-300'
                        : 'text-slate-500'
                  }`}
                >
                  {formatSignedBaht(bankDiff)}
                </span>
              </div>
              <div className="flex justify-between pt-1.5 border-t border-slate-800/80">
                <span className="text-slate-300">Net budget impact</span>
                <span
                  className={`font-semibold tabular-nums ${
                    netBudgetDeduction > 0 ? 'text-amber-300' : 'text-slate-400'
                  }`}
                >
                  {netBudgetDeduction > 0
                    ? `-฿${netBudgetDeduction.toLocaleString()}`
                    : '฿0'}
                </span>
              </div>
            </>
          )}
        </div>

        <label className="flex items-start gap-2.5 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={syncDeductsBudget}
            onChange={(e) => setSyncDeductsBudget(e.target.checked)}
            className="accent-emerald-500 w-4 h-4 mt-0.5"
          />
          <span>
            Deduct net missing difference from my spending budget while
            unattributed
          </span>
        </label>
        <div className="flex gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="btn-press flex-1 h-12 rounded-xl bg-slate-800 font-semibold"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={
              isSubmitting ||
              !hasDiscrepancy ||
              hasNegativeInput ||
              exceedsMaxAmount
            }
            className={`btn-press flex-1 h-12 rounded-xl font-bold ${
              isSubmitting ||
              !hasDiscrepancy ||
              hasNegativeInput ||
              exceedsMaxAmount
                ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
                : 'bg-emerald-500 text-slate-950'
            }`}
          >
            {isSubmitting ? 'Updating...' : 'Update'}
          </button>
        </div>
      </form>
    </div>
  );
}
