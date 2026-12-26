import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRightLeft,
  Calendar,
  CheckCircle2,
} from 'lucide-react';
import {
  type Account,
  type AppSettings,
  type BudgetCycle,
  type SyncDiscrepancyGroup,
  type TxType,
} from '../db/schema';
import { attributeSyncDiscrepancy } from '../db/repository';
import {
  getTransactionAccountDeltas,
  MAX_SAFE_AMOUNT,
  offsetIsoDate,
  roundCurrency,
} from '../logic/allowance';

type AttributableType = Exclude<TxType, 'sync_adjustment'>;

interface AttributeDiscrepancyModalProps {
  cycle: BudgetCycle;
  group: SyncDiscrepancyGroup;
  settings: AppSettings;
  today: string;
  onClose: () => void;
  onNotify: (label: string, undo?: () => Promise<void>) => void;
}

function formatSignedBaht(amount: number): string {
  if (amount === 0) return '฿0';
  const sign = amount < 0 ? '-' : '+';
  return `${sign}฿${Math.abs(amount).toLocaleString()}`;
}

function getSmartDefaults(
  group: Pick<SyncDiscrepancyGroup, 'cashDiff' | 'bankDiff'>,
  defaultAccount: Account
): { txType: AttributableType; account: Account } {
  if (group.bankDiff < 0 && group.cashDiff > 0) {
    return { txType: 'transfer', account: 'bank' };
  }
  if (group.cashDiff < 0 && group.bankDiff > 0) {
    return { txType: 'transfer', account: 'on_hand' };
  }
  if (group.cashDiff < 0) {
    return { txType: 'spend', account: 'on_hand' };
  }
  if (group.bankDiff < 0) {
    return { txType: 'spend', account: 'bank' };
  }
  if (group.cashDiff > 0) {
    return { txType: 'income', account: 'on_hand' };
  }
  if (group.bankDiff > 0) {
    return { txType: 'income', account: 'bank' };
  }
  return { txType: 'spend', account: defaultAccount };
}

export function AttributeDiscrepancyModal({
  cycle,
  group,
  settings,
  today,
  onClose,
  onNotify,
}: AttributeDiscrepancyModalProps) {
  const initialDefaults = getSmartDefaults(group, settings.defaultAccount);

  const [txType, setTxType] = useState<AttributableType>(
    initialDefaults.txType
  );
  const [account, setAccount] = useState<Account>(initialDefaults.account);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [effectiveDate, setEffectiveDate] = useState(group.effectiveDate);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);

  const toggleTag = (target: string) => {
    const key = target.trim().toLowerCase();
    setSelectedTags((prev) =>
      prev.some((t) => t.toLowerCase() === key)
        ? prev.filter((t) => t.toLowerCase() !== key)
        : [...prev, target]
    );
  };
  const [incomeAffectsBudget, setIncomeAffectsBudget] = useState(false);
  const [preCycleSpendAffectsBudget, setPreCycleSpendAffectsBudget] =
    useState(false);
  const [confirmWiden, setConfirmWiden] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [errorSeq, setErrorSeq] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const dateInputRef = useRef<HTMLInputElement>(null);

  const reportError = (msg: string) => {
    setFormError(msg);
    setErrorSeq((s) => s + 1);
  };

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
  const isBeforeCycle = effectiveDate < cycle.startDate;

  const formatDateBadge = (iso: string) => {
    if (iso === today) return 'Today';
    if (iso === yesterday) return 'Yesterday';
    if (iso === twoDaysAgo) return '2 days ago';
    const [, m, d] = iso.split('-');
    return `${d}/${m}`;
  };

  const quickDates = [
    ...(group.effectiveDate !== today &&
    group.effectiveDate !== yesterday &&
    group.effectiveDate !== twoDaysAgo
      ? [
          {
            label: `Sync (${formatDateBadge(group.effectiveDate)})`,
            value: group.effectiveDate,
          },
        ]
      : []),
    { label: 'Today', value: today },
    { label: 'Yesterday', value: yesterday },
    { label: '2 days ago', value: twoDaysAgo },
  ];

  const isCustomDate = !quickDates.some((d) => d.value === effectiveDate);

  const toAccount: Account | undefined =
    txType === 'transfer'
      ? account === 'bank'
        ? 'on_hand'
        : 'bank'
      : undefined;

  const parsedNum = roundCurrency(Number(amount));
  const validPositiveNum =
    Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : 0;

  const candidateDeltas =
    validPositiveNum > 0
      ? getTransactionAccountDeltas({
          type: txType,
          amount: validPositiveNum,
          account,
          toAccount,
        })
      : { cashDelta: 0, bankDelta: 0 };

  const nextCashDiff = roundCurrency(group.cashDiff - candidateDeltas.cashDelta);
  const nextBankDiff = roundCurrency(group.bankDiff - candidateDeltas.bankDelta);

  const currentAbsGap = roundCurrency(
    Math.abs(group.cashDiff) + Math.abs(group.bankDiff)
  );
  const nextAbsGap = roundCurrency(
    Math.abs(nextCashDiff) + Math.abs(nextBankDiff)
  );
  const widensGap = validPositiveNum > 0 && nextAbsGap > currentAbsGap;
  const fullyExplainedAfter =
    validPositiveNum > 0 && nextCashDiff === 0 && nextBankDiff === 0;

  // Helpful 1-tap suggested amount based on current mode & selected account
  const suggestedAmount = (() => {
    if (txType === 'transfer') {
      if (account === 'bank' && group.bankDiff < 0 && group.cashDiff > 0) {
        return Math.min(Math.abs(group.bankDiff), group.cashDiff);
      }
      if (account === 'on_hand' && group.cashDiff < 0 && group.bankDiff > 0) {
        return Math.min(Math.abs(group.cashDiff), group.bankDiff);
      }
      const srcDiff = account === 'bank' ? group.bankDiff : group.cashDiff;
      return srcDiff < 0 ? Math.abs(srcDiff) : 0;
    }
    const targetDiff = account === 'on_hand' ? group.cashDiff : group.bankDiff;
    if (txType === 'spend' && targetDiff < 0) return Math.abs(targetDiff);
    if (txType === 'income' && targetDiff > 0) return targetDiff;
    return 0;
  })();

  const submitAttribution = async (keepOpen: boolean) => {
    if (submittingRef.current) return;
    setFormError(null);
    if (!Number.isFinite(parsedNum) || parsedNum <= 0) {
      reportError('Enter a valid amount greater than ฿0.');
      return;
    }
    if (parsedNum > MAX_SAFE_AMOUNT) {
      reportError('Amount exceeds maximum supported limit.');
      return;
    }
    if (widensGap && !confirmWiden) {
      setConfirmWiden(true);
      return;
    }

    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      const { undo } = await attributeSyncDiscrepancy(
        cycle,
        group.syncGroupId,
        {
          type: txType,
          amount: parsedNum,
          account,
          toAccount,
          affectsBudget:
            txType === 'spend'
              ? isBeforeCycle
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
        }
      );

      onNotify(
        fullyExplainedAfter
          ? 'Discrepancy fully attributed'
          : 'Discrepancy item attributed',
        undo
      );

      if (!keepOpen || fullyExplainedAfter) {
        onClose();
        return;
      }

      const nextDefaults = getSmartDefaults(
        { cashDiff: nextCashDiff, bankDiff: nextBankDiff },
        settings.defaultAccount
      );
      setTxType(nextDefaults.txType);
      setAccount(nextDefaults.account);
      setAmount('');
      setNote('');
      setSelectedTags([]);
      setConfirmWiden(false);
    } catch (err) {
      reportError(
        err instanceof Error ? err.message : 'Unable to attribute discrepancy.'
      );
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
        aria-labelledby="attribute-modal-title"
        onSubmit={(e) => {
          e.preventDefault();
          void submitAttribution(false);
        }}
        className="animate-sheet-up md:animate-modal-pop w-full max-w-md max-h-[90dvh] overflow-y-auto bg-slate-900 rounded-t-3xl md:rounded-3xl p-5 pt-3 md:pt-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-4 border border-slate-800 shadow-2xl"
      >
        <div
          aria-hidden="true"
          className="md:hidden w-10 h-1 rounded-full bg-slate-700/80 mx-auto"
        />
        <div className="flex items-center justify-between gap-2">
          <div>
            <span
              id="attribute-modal-title"
              className="text-xs font-semibold uppercase tracking-wider text-amber-300"
            >
              Attribute Sync Discrepancy
            </span>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Synced ({formatDateBadge(group.effectiveDate)}) • Live balances
              stay locked
            </p>
          </div>
          <div className="text-right text-xs tabular-nums shrink-0">
            {group.cashDiff !== 0 && (
              <span
                className={`block font-semibold ${
                  group.cashDiff < 0 ? 'text-rose-300' : 'text-emerald-300'
                }`}
              >
                Cash {formatSignedBaht(group.cashDiff)}
              </span>
            )}
            {group.bankDiff !== 0 && (
              <span
                className={`block font-semibold ${
                  group.bankDiff < 0 ? 'text-rose-300' : 'text-emerald-300'
                }`}
              >
                Bank {formatSignedBaht(group.bankDiff)}
              </span>
            )}
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2 bg-slate-950 p-1 rounded-xl">
          {(['spend', 'transfer', 'income'] as AttributableType[]).map(
            (mode) => (
              <button
                type="button"
                key={mode}
                onClick={() => {
                  setTxType(mode);
                  setConfirmWiden(false);
                  setFormError(null);
                }}
                className={`py-2.5 rounded-lg text-sm font-semibold capitalize ${
                  txType === mode ? 'bg-slate-800 text-white' : 'text-slate-400'
                }`}
              >
                {mode}
              </button>
            )
          )}
        </div>

        <div>
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step="any"
            autoFocus
            aria-label="Attribution amount"
            placeholder="฿ 0"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setConfirmWiden(false);
              setFormError(null);
            }}
            className="w-full text-center text-4xl font-bold tabular-nums bg-transparent border-b border-slate-800 py-2 focus:outline-none focus:border-emerald-500"
          />
          {suggestedAmount > 0 && validPositiveNum !== suggestedAmount && (
            <div className="flex justify-center mt-2">
              <button
                type="button"
                onClick={() => {
                  setAmount(String(suggestedAmount));
                  setConfirmWiden(false);
                  setFormError(null);
                }}
                className="px-3 py-1 rounded-full bg-slate-800 hover:bg-slate-700 text-[11px] font-medium text-emerald-300 tabular-nums transition"
              >
                Use ฿{suggestedAmount.toLocaleString()}
              </button>
            </div>
          )}
        </div>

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

        {txType === 'transfer' ? (
          <button
            type="button"
            onClick={() => {
              setAccount(account === 'bank' ? 'on_hand' : 'bank');
              setConfirmWiden(false);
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
                  setConfirmWiden(false);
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

        <input
          type="text"
          aria-label="Note"
          placeholder="Add a note (e.g., ATM withdrawal, Lunch)..."
          value={note}
          onChange={(e) => setNote(e.target.value)}
          maxLength={80}
          className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-sm placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
        />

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
          {quickDates.map((d) => (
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
              max={today}
              onChange={(e) => {
                if (e.target.value) setEffectiveDate(e.target.value);
              }}
              className="absolute inset-0 opacity-0 cursor-pointer"
              aria-label="Pick past date"
            />
          </button>
        </div>

        {txType === 'spend' && isBeforeCycle && (
          <label className="flex items-start gap-2.5 text-xs text-amber-200/90 bg-amber-500/10 border border-amber-500/25 rounded-xl px-3 py-2.5">
            <input
              type="checkbox"
              checked={preCycleSpendAffectsBudget}
              onChange={(e) => setPreCycleSpendAffectsBudget(e.target.checked)}
              className="accent-emerald-500 w-4 h-4 mt-0.5 shrink-0"
            />
            <span>
              Before cycle start ({cycle.startDate}) — also deduct from this
              cycle&apos;s spending budget
            </span>
          </label>
        )}

        {txType !== 'transfer' && settings.tags.length > 0 && (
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
              {settings.tags.map((t) => {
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

        {/* Live Remainder Preview */}
        {validPositiveNum > 0 && (
          <div className="rounded-xl bg-slate-950 border border-slate-800 px-3.5 py-2.5 text-xs">
            {fullyExplainedAfter ? (
              <p className="text-emerald-400 font-semibold flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                Fully explains this sync discrepancy!
              </p>
            ) : (
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Remaining unexplained</span>
                <span className="font-semibold tabular-nums text-slate-200">
                  Cash {formatSignedBaht(nextCashDiff)} • Bank{' '}
                  {formatSignedBaht(nextBankDiff)}
                </span>
              </div>
            )}
          </div>
        )}

        {confirmWiden && widensGap && (
          <div className="rounded-xl bg-amber-500/15 border border-amber-500/35 px-3.5 py-2.5 text-xs text-amber-200 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <span>
              This widens the total unexplained gap from ฿
              {currentAbsGap.toLocaleString()} to ฿
              {nextAbsGap.toLocaleString()} (okay if you&apos;ll enter an
              offsetting transfer next). Tap save again to confirm.
            </span>
          </div>
        )}

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="btn-press px-4 h-12 rounded-xl bg-slate-800 font-semibold text-sm"
          >
            Cancel
          </button>
          {!fullyExplainedAfter && (
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => void submitAttribution(true)}
              className="btn-press flex-1 h-12 rounded-xl bg-slate-800 border border-emerald-500/40 text-emerald-300 font-semibold text-xs px-2 disabled:opacity-50"
            >
              {confirmWiden ? 'Confirm + More' : 'Save & Add More'}
            </button>
          )}
          <button
            type="submit"
            disabled={isSubmitting}
            className="btn-press flex-1 h-12 rounded-xl bg-emerald-500 text-slate-950 font-bold text-sm disabled:opacity-50"
          >
            {isSubmitting
              ? 'Saving...'
              : confirmWiden
                ? 'Confirm & Done'
                : 'Save & Done'}
          </button>
        </div>
      </form>
    </div>
  );
}
