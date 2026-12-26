import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRightLeft,
  Calendar,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  type Account,
  type AppSettings,
  type BudgetCycle,
  type Transaction,
  type TxType,
} from '../db/schema';
import {
  addTransaction,
  deleteTransaction,
  restoreTransaction,
  updateTransaction,
} from '../db/repository';
import {
  computeBalances,
  deriveSyncDiscrepancyGroups,
  getTransactionTags,
  MAX_SAFE_AMOUNT,
  normalizeTagList,
  offsetIsoDate,
  roundCurrency,
} from '../logic/allowance';

interface TransactionModalProps {
  cycle: BudgetCycle;
  transactions: Transaction[];
  settings: AppSettings;
  today: string;
  editingTx: Transaction | null;
  presetAccount?: Account;
  onClose: () => void;
  onNotify: (label: string, undo?: () => Promise<void>) => void;
  onAttributeSyncGroup?: (syncGroupId: string) => void;
}

export function TransactionModal({
  cycle,
  transactions,
  settings,
  today,
  editingTx,
  presetAccount,
  onClose,
  onNotify,
  onAttributeSyncGroup,
}: TransactionModalProps) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [errorSeq, setErrorSeq] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [txType, setTxType] = useState<TxType>(editingTx?.type ?? 'spend');
  const [account, setAccount] = useState<Account>(
    editingTx?.account ?? presetAccount ?? settings.defaultAccount ?? 'on_hand'
  );
  const [amount, setAmount] = useState(
    editingTx ? String(Math.abs(editingTx.amount)) : ''
  );
  const [note, setNote] = useState(editingTx?.note ?? '');
  const [effectiveDate, setEffectiveDate] = useState(
    editingTx?.effectiveDate ?? today
  );
  const [selectedTags, setSelectedTags] = useState<string[]>(() =>
    editingTx ? getTransactionTags(editingTx) : []
  );
  const availableTags = normalizeTagList([...settings.tags, ...selectedTags]);

  const toggleTag = (target: string) => {
    const key = target.trim().toLowerCase();
    setSelectedTags((prev) =>
      prev.some((t) => t.toLowerCase() === key)
        ? prev.filter((t) => t.toLowerCase() !== key)
        : [...prev, target]
    );
  };
  const [incomeAffectsBudget, setIncomeAffectsBudget] = useState(
    Boolean(editingTx?.affectsBudget)
  );
  const [preCycleSpendAffectsBudget, setPreCycleSpendAffectsBudget] = useState(
    editingTx?.type === 'spend' &&
      (editingTx.effectiveDate < cycle.startDate ||
        editingTx.affectsBudget === false)
      ? editingTx.affectsBudget !== false
      : false
  );
  const dateInputRef = useRef<HTMLInputElement>(null);

  const reportError = (msg: string) => {
    setFormError(msg);
    setErrorSeq((s) => s + 1);
  };

  useEffect(() => {
    if (!confirmDelete) return;
    const timer = window.setTimeout(() => setConfirmDelete(false), 3500);
    return () => window.clearTimeout(timer);
  }, [confirmDelete]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const yesterday = offsetIsoDate(today, -1);
  const twoDaysAgo = offsetIsoDate(today, -2);

  const baseBalancesForForm = computeBalances(
    cycle,
    editingTx ? transactions.filter((t) => t.id !== editingTx.id) : transactions
  );
  const availableForSelectedAccount =
    account === 'on_hand'
      ? baseBalancesForForm.onHand
      : baseBalancesForForm.bank;

  const formatDateBadge = (iso: string) => {
    if (iso === today) return 'Today';
    if (iso === yesterday) return 'Yesterday';
    if (iso === twoDaysAgo) return '2 days ago';
    const [, m, d] = iso.split('-');
    return `${d}/${m}`;
  };

  const isCustomDate =
    effectiveDate !== today &&
    effectiveDate !== yesterday &&
    effectiveDate !== twoDaysAgo;

  const isBeforeCycle = effectiveDate < cycle.startDate;
  const showSpendBudgetToggle =
    txType === 'spend' &&
    (isBeforeCycle || editingTx?.affectsBudget === false);

  const pickerMaxDate =
    editingTx && editingTx.effectiveDate > today
      ? editingTx.effectiveDate
      : today;

  const handleSaveLog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    setFormError(null);

    if (editingTx && editingTx.type === 'sync_adjustment') {
      submittingRef.current = true;
      setIsSubmitting(true);
      try {
        const previousCopy = { ...editingTx };
        const linkedGroup = editingTx.syncGroupId
          ? deriveSyncDiscrepancyGroups(transactions).find(
              (g) => g.syncGroupId === editingTx.syncGroupId
            )
          : undefined;
        const canAffectBudget = linkedGroup
          ? linkedGroup.netDiff < 0
          : editingTx.amount < 0;
        await updateTransaction(cycle, editingTx.id, {
          type: 'sync_adjustment',
          amount: editingTx.amount,
          account: editingTx.account,
          affectsBudget: canAffectBudget ? incomeAffectsBudget : false,
          tags: getTransactionTags(editingTx),
          note: note.trim() || undefined,
          effectiveDate: editingTx.effectiveDate,
        });
        onClose();
        onNotify('Entry updated', () => restoreTransaction(cycle, previousCopy));
      } catch (err) {
        reportError(
          err instanceof Error ? err.message : 'Unable to update entry.'
        );
      } finally {
        submittingRef.current = false;
        setIsSubmitting(false);
      }
      return;
    }

    const num = roundCurrency(Number(amount));
    if (!Number.isFinite(num) || num <= 0) {
      reportError('Enter a valid amount greater than ฿0.');
      return;
    }
    if (num > MAX_SAFE_AMOUNT) {
      reportError('Amount exceeds maximum supported limit.');
      return;
    }

    if (
      !editingTx?.attributedFromSyncGroupId &&
      (txType === 'spend' || txType === 'transfer') &&
      num > availableForSelectedAccount
    ) {
      const accLabel =
        account === 'on_hand' ? 'On-Hand Cash' : 'Bank Account';
      reportError(
        `Insufficient ${accLabel} balance (฿${availableForSelectedAccount.toLocaleString()} available).`
      );
      return;
    }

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
          ? showSpendBudgetToggle
            ? preCycleSpendAffectsBudget
            : true
          : txType === 'income'
            ? incomeAffectsBudget
            : false,
      tags:
        txType === 'transfer'
          ? undefined
          : selectedTags.length > 0
            ? selectedTags
            : undefined,
      note: note.trim() || undefined,
      effectiveDate,
    };

    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      if (editingTx) {
        const previousCopy = { ...editingTx };
        await updateTransaction(cycle, editingTx.id, payload);
        onClose();
        onNotify('Entry updated', () => restoreTransaction(cycle, previousCopy));
      } else {
        const id = await addTransaction(cycle, payload);
        onClose();
        onNotify('Entry logged', async () => {
          await deleteTransaction(cycle, id);
        });
      }
    } catch (err) {
      reportError(
        err instanceof Error ? err.message : 'Unable to save entry.'
      );
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!editingTx || submittingRef.current) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      const deletedCopy = await deleteTransaction(cycle, editingTx.id);
      onClose();
      if (deletedCopy) {
        onNotify('Entry deleted', () => restoreTransaction(cycle, deletedCopy));
      }
    } catch {
      onNotify('Unable to delete entry');
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="animate-backdrop-in fixed inset-0 bg-black/60 backdrop-blur-[2px] flex items-end md:items-center justify-center z-50"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="transaction-modal-title"
        onSubmit={handleSaveLog}
        className="animate-sheet-up md:animate-modal-pop w-full max-w-md max-h-[90dvh] overflow-y-auto bg-slate-900 rounded-t-3xl md:rounded-3xl p-5 pt-3 md:pt-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-4 border border-slate-800 shadow-2xl"
      >
        <div
          aria-hidden="true"
          className="md:hidden w-10 h-1 rounded-full bg-slate-700/80 mx-auto"
        />
        <div className="flex items-center justify-between">
          <span
            id="transaction-modal-title"
            className="text-xs font-semibold uppercase tracking-wider text-slate-400"
          >
            {editingTx ? 'Edit Entry' : 'New Entry'}
          </span>
          {editingTx && (
            <button
              type="button"
              disabled={isSubmitting}
              onClick={handleDelete}
              className={`btn-press flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold disabled:opacity-50 ${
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

        {editingTx?.attributedFromSyncGroupId && (
          <div className="rounded-xl bg-amber-500/10 border border-amber-500/25 px-3 py-2 text-[11px] text-amber-200/90">
            Attributed from Balance Sync — editing adjusts remaining sync
            discrepancy while keeping live balances locked.
          </div>
        )}

        {editingTx?.type === 'sync_adjustment' ? (
          <div className="rounded-xl bg-slate-950 border border-slate-800 p-4 space-y-2.5">
            <p className="text-xs uppercase tracking-wider text-slate-400">
              Balance Sync Adjustment (
              {editingTx.account === 'on_hand' ? 'On-Hand Cash' : 'Bank'})
            </p>
            <p
              className={`text-2xl font-bold tabular-nums ${
                editingTx.amount < 0 ? 'text-rose-300' : 'text-emerald-300'
              }`}
            >
              {editingTx.amount < 0 ? '-' : '+'}฿
              {Math.abs(editingTx.amount).toLocaleString()}
            </p>
            {(() => {
              const linkedGroup = editingTx.syncGroupId
                ? deriveSyncDiscrepancyGroups(transactions).find(
                    (g) => g.syncGroupId === editingTx.syncGroupId
                  )
                : undefined;
              const showBudgetToggle = linkedGroup
                ? linkedGroup.netDiff < 0
                : editingTx.amount < 0;
              return (
                <>
                  {showBudgetToggle && (
                    <label className="flex items-center gap-2.5 text-xs text-slate-300 pt-1">
                      <input
                        type="checkbox"
                        checked={incomeAffectsBudget}
                        onChange={(e) =>
                          setIncomeAffectsBudget(e.target.checked)
                        }
                        className="accent-emerald-500 w-4 h-4"
                      />
                      Deduct net missing funds from spending budget
                    </label>
                  )}
                  {editingTx.syncGroupId && onAttributeSyncGroup && (
                    <button
                      type="button"
                      onClick={() => {
                        const gid = editingTx.syncGroupId!;
                        onClose();
                        onAttributeSyncGroup(gid);
                      }}
                      className="w-full py-2 px-3 rounded-xl bg-amber-400/15 border border-amber-400/35 text-amber-200 text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-amber-400/25 transition"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      Attribute This Discrepancy
                    </button>
                  )}
                </>
              );
            })()}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-2 bg-slate-950 p-1 rounded-xl">
              {(['spend', 'transfer', 'income'] as TxType[]).map((mode) => (
                <button
                  type="button"
                  key={mode}
                  onClick={() => {
                    setTxType(mode);
                    setFormError(null);
                  }}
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

            <div>
              <input
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                autoFocus={!editingTx}
                aria-label="Transaction amount"
                placeholder="฿ 0"
                value={amount}
                onChange={(e) => {
                  setAmount(e.target.value);
                  setFormError(null);
                }}
                className="w-full text-center text-4xl font-bold tabular-nums bg-transparent border-b border-slate-800 py-2 focus:outline-none focus:border-emerald-500"
              />
              {(txType === 'spend' || txType === 'transfer') && (
                <p className="text-[11px] text-center text-slate-500 mt-1 tabular-nums">
                  Available in{' '}
                  {account === 'on_hand' ? 'On-Hand Cash' : 'Bank Account'}: ฿
                  {availableForSelectedAccount.toLocaleString()}
                </p>
              )}
            </div>
          </>
        )}

        {formError && (
          <div
            key={errorSeq}
            role="alert"
            className="animate-shake rounded-xl bg-rose-500/15 border border-rose-500/30 px-3.5 py-2.5 text-xs text-rose-200 flex items-center gap-2"
          >
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{formError}</span>
          </div>
        )}

        <input
          type="text"
          aria-label="Note"
          placeholder="Add a note (e.g., Lunch, BTS top-up)..."
          value={note}
          onChange={(e) => setNote(e.target.value)}
          maxLength={80}
          className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
        />

        {editingTx?.type !== 'sync_adjustment' && (
          <>
            {txType === 'transfer' ? (
              <button
                type="button"
                onClick={() => {
                  setAccount(account === 'bank' ? 'on_hand' : 'bank');
                  setFormError(null);
                }}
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
                    onClick={() => {
                      setAccount(acc);
                      setFormError(null);
                    }}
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
                  className={`px-3 py-1.5 rounded-full text-xs font-medium shrink-0 transition ${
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
                  max={pickerMaxDate}
                  onChange={(e) => {
                    if (e.target.value) setEffectiveDate(e.target.value);
                  }}
                  className="absolute inset-0 opacity-0 cursor-pointer"
                  aria-label="Pick past date"
                />
              </button>
            </div>

            {showSpendBudgetToggle && (
              <label className="flex items-start gap-2.5 text-xs text-amber-200/90 bg-amber-500/10 border border-amber-500/25 rounded-xl px-3 py-2.5">
                <input
                  type="checkbox"
                  checked={preCycleSpendAffectsBudget}
                  onChange={(e) =>
                    setPreCycleSpendAffectsBudget(e.target.checked)
                  }
                  className="accent-emerald-500 w-4 h-4 mt-0.5 shrink-0"
                />
                <span>
                  {isBeforeCycle
                    ? `Before cycle start (${cycle.startDate}) — also deduct from this cycle's spending budget`
                    : "Deduct this expense from this cycle's spending budget"}{' '}
                  (leave unchecked to only update your{' '}
                  {account === 'on_hand' ? 'cash' : 'bank'} balance)
                </span>
              </label>
            )}

            {txType !== 'transfer' && availableTags.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between px-0.5">
                  <span className="text-[11px] font-medium text-slate-400">
                    Tags
                    {selectedTags.length > 0
                      ? ` (${selectedTags.length} selected)`
                      : ''}
                  </span>
                  {selectedTags.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setSelectedTags([])}
                      className="btn-press text-[11px] font-semibold text-slate-400 hover:text-slate-200"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {availableTags.map((t) => {
                    const isSelected = selectedTags.some(
                      (s) => s.toLowerCase() === t.toLowerCase()
                    );
                    return (
                      <button
                        type="button"
                        key={t}
                        onClick={() => toggleTag(t)}
                        aria-pressed={isSelected}
                        className={`btn-press px-3 py-1.5 rounded-full text-xs font-medium border ${
                          isSelected
                            ? 'bg-emerald-500 border-emerald-500 text-slate-950 font-semibold'
                            : 'bg-slate-800 border-slate-700/80 text-slate-300'
                        }`}
                      >
                        {t}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="btn-press flex-1 h-12 rounded-xl bg-slate-800 font-semibold"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={isSubmitting}
            className="btn-press flex-2 h-12 rounded-xl bg-emerald-500 text-slate-950 font-bold disabled:opacity-50"
          >
            {isSubmitting
              ? 'Saving...'
              : editingTx
                ? 'Save Changes'
                : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
}
