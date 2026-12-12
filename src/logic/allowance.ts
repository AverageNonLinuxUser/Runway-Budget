import { type BudgetCycle, type Transaction } from '../db/schema';

export function getLocalDateString(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function daysBetweenInclusive(startStr: string, endStr: string): number {
  const start = new Date(`${startStr}T00:00:00`);
  const end = new Date(`${endStr}T00:00:00`);
  const diffMs = end.getTime() - start.getTime();
  return Math.max(1, Math.floor(diffMs / 86_400_000) + 1);
}

export function computeBalances(cycle: BudgetCycle, txs: Transaction[]) {
  let onHand = cycle.initialOnHand;
  let bank = cycle.initialBank;
  // Fallback for any older cycle records created before totalBudget existed
  let remainingBudget =
    cycle.totalBudget ?? cycle.initialOnHand + cycle.initialBank;

  for (const tx of txs) {
    if (tx.type === 'spend') {
      if (tx.account === 'on_hand') onHand -= tx.amount;
      else bank -= tx.amount;
      remainingBudget -= tx.amount;
    } else if (tx.type === 'income' || tx.type === 'sync_adjustment') {
      if (tx.account === 'on_hand') onHand += tx.amount;
      else bank += tx.amount;
      if (tx.affectsBudget) {
        remainingBudget += tx.amount;
      }
    } else if (tx.type === 'transfer' && tx.toAccount) {
      if (tx.account === 'on_hand' && tx.toAccount === 'bank') {
        onHand -= tx.amount;
        bank += tx.amount;
      } else if (tx.account === 'bank' && tx.toAccount === 'on_hand') {
        bank -= tx.amount;
        onHand += tx.amount;
      }
    }
  }

  const totalAssets = onHand + bank;
  const bufferedBudget = remainingBudget * (1 - cycle.bufferPercent / 100);
  const spendableTotal = Math.min(bufferedBudget, totalAssets);

  return {
    onHand,
    bank,
    total: totalAssets,
    remainingBudget,
    spendableTotal,
  };
}

export function calculateMorningLock(
  cycle: BudgetCycle,
  allTxs: Transaction[],
  today: string
) {
  const priorTxs = allTxs.filter((tx) => tx.effectiveDate < today);
  const { spendableTotal } = computeBalances(cycle, priorTxs);
  const remainingDays = daysBetweenInclusive(today, cycle.endDate);
  const lockedAllowance = Math.floor(spendableTotal / remainingDays);

  return {
    startOfDayTotal: spendableTotal,
    lockedAllowance,
    remainingDays,
  };
}