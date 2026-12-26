import { useRef, useState } from 'react';
import { startNewCycle } from '../db/repository';
import {
  getLocalDateString,
  offsetIsoDate,
  roundCurrency,
} from '../logic/allowance';

interface OnboardingViewProps {
  today: string;
  onNotify: (message: string) => void;
}

export function OnboardingView({ today, onNotify }: OnboardingViewProps) {
  const [initBudget, setInitBudget] = useState('3000');
  const [initCash, setInitCash] = useState('500');
  const [initBank, setInitBank] = useState('10000');
  const [startDate, setStartDate] = useState(today);
  const [endDate, setEndDate] = useState(() => offsetIsoDate(today, 14));
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const handleStartCycle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    try {
      const freshToday = getLocalDateString();
      const safeStart = startDate > freshToday ? freshToday : startDate;
      await startNewCycle(null, {
        totalBudget: Math.max(0, roundCurrency(Number(initBudget) || 0)),
        startDate: safeStart,
        endDate: endDate < safeStart ? safeStart : endDate,
        initialOnHand: Math.max(0, roundCurrency(Number(initCash) || 0)),
        initialBank: Math.max(0, roundCurrency(Number(initBank) || 0)),
        bufferPercent: 0,
      });
    } catch {
      onNotify('Unable to save cycle — check device storage');
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-[100dvh] w-full bg-slate-950 text-slate-100 p-6 flex flex-col justify-center items-center">
      <div className="animate-view-in w-full max-w-md">
        <h1 className="text-2xl font-bold mb-2">Start Budget Cycle</h1>
        <p className="text-xs text-slate-400 mb-6">
          Set your spending cap separately from your actual bank and cash
          balances.
        </p>
        <form onSubmit={handleStartCycle} className="space-y-4">
          <label className="block">
            <span className="text-sm font-medium text-emerald-400">
              Cycle Spending Budget (฿)
            </span>
            <input
              type="number"
              inputMode="decimal"
              min={0}
              step="any"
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
                min={0}
                step="any"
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
                min={0}
                step="any"
                value={initBank}
                onChange={(e) => setInitBank(e.target.value)}
                className="mt-1 w-full rounded-xl bg-slate-900 border border-slate-800 p-3 text-base"
              />
            </label>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="text-sm text-slate-400">Start Date</span>
              <input
                type="date"
                value={startDate}
                max={today}
                onChange={(e) => {
                  const next = e.target.value;
                  if (!next) return;
                  setStartDate(next);
                  if (next > endDate) {
                    setEndDate(next);
                  }
                }}
                className="mt-1 w-full rounded-xl bg-slate-900 border border-slate-800 p-3 text-base"
              />
            </label>
            <label className="block">
              <span className="text-sm text-slate-400">Deadline Date</span>
              <input
                type="date"
                value={endDate}
                min={startDate}
                onChange={(e) => {
                  if (e.target.value) setEndDate(e.target.value);
                }}
                className="mt-1 w-full rounded-xl bg-slate-900 border border-slate-800 p-3 text-base"
              />
            </label>
          </div>
          <button
            type="submit"
            disabled={isSubmitting}
            className="btn-press w-full py-3.5 rounded-xl bg-emerald-500 text-slate-950 font-semibold text-lg disabled:opacity-50"
          >
            {isSubmitting ? 'Starting...' : 'Start Runway'}
          </button>
        </form>
      </div>
    </div>
  );
}
