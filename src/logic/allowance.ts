import { type BudgetCycle, type Transaction } from '../db/schema';

export function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function toSatang(amount: number): number {
  return Math.round(amount * 100);
}

function fromSatang(satang: number): number {
  return satang / 100;
}

export function isValidIsoDate(dateStr: unknown): dateStr is string {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return false;
  }
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function getLocalDateString(offsetDays = 0, baseDate = new Date()): string {
  const d = new Date(baseDate);
  d.setDate(d.getDate() + offsetDays);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function offsetIsoDate(isoDate: string, offsetDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return getLocalDateString(offsetDays, dt);
}

export function daysBetweenInclusive(startStr: string, endStr: string): number {
  if (!isValidIsoDate(startStr) || !isValidIsoDate(endStr)) {
    return 1;
  }
  const [sy, sm, sd] = startStr.split('-').map(Number);
  const [ey, em, ed] = endStr.split('-').map(Number);
  // Use UTC midnight so DST transitions (23h / 25h days) never skew calendar day counts
  const startUtc = Date.UTC(sy, sm - 1, sd);
  const endUtc = Date.UTC(ey, em - 1, ed);
  const diffDays = Math.round((endUtc - startUtc) / 86_400_000);
  return Math.max(1, diffDays + 1);
}

export function computeBalances(cycle: BudgetCycle, txs: Transaction[]) {
  let onHandSatang = toSatang(cycle.initialOnHand);
  let bankSatang = toSatang(cycle.initialBank);

  // Fallback for any older cycle records created before totalBudget existed
  const baseBudget =
    cycle.totalBudget ?? roundCurrency(cycle.initialOnHand + cycle.initialBank);
  const baseBudgetSatang = toSatang(baseBudget);
  let remainingBudgetSatang = baseBudgetSatang;
  let extraBudgetIncomeSatang = 0;

  for (const tx of txs) {
    const amtSatang = toSatang(tx.amount);
    if (tx.type === 'spend') {
      if (tx.account === 'on_hand') onHandSatang -= amtSatang;
      else bankSatang -= amtSatang;
      if (tx.affectsBudget !== false) {
        remainingBudgetSatang -= amtSatang;
      }
    } else if (tx.type === 'income' || tx.type === 'sync_adjustment') {
      if (tx.account === 'on_hand') onHandSatang += amtSatang;
      else bankSatang += amtSatang;
      if (tx.affectsBudget) {
        remainingBudgetSatang += amtSatang;
        if (tx.type === 'income' && amtSatang > 0) {
          extraBudgetIncomeSatang += amtSatang;
        }
      }
    } else if (tx.type === 'transfer' && tx.toAccount) {
      if (tx.account === 'on_hand' && tx.toAccount === 'bank') {
        onHandSatang -= amtSatang;
        bankSatang += amtSatang;
      } else if (tx.account === 'bank' && tx.toAccount === 'on_hand') {
        bankSatang -= amtSatang;
        onHandSatang += amtSatang;
      }
    }
  }

  const effectiveBudgetCapSatang = baseBudgetSatang + extraBudgetIncomeSatang;
  // Fixed reserve amount based on the cycle's effective spending budget cap, clamped to 0
  const bufferReserveSatang = Math.round(
    effectiveBudgetCapSatang * (Math.max(0, cycle.bufferPercent) / 100)
  );
  const bufferedBudgetSatang = Math.max(
    0,
    remainingBudgetSatang - bufferReserveSatang
  );

  const totalAssetsSatang = onHandSatang + bankSatang;
  const spendableTotalSatang = Math.max(
    0,
    Math.min(bufferedBudgetSatang, totalAssetsSatang)
  );

  return {
    onHand: fromSatang(onHandSatang),
    bank: fromSatang(bankSatang),
    total: fromSatang(totalAssetsSatang),
    remainingBudget: fromSatang(remainingBudgetSatang),
    effectiveBudgetCap: fromSatang(effectiveBudgetCapSatang),
    bufferReserve: fromSatang(bufferReserveSatang),
    spendableTotal: fromSatang(spendableTotalSatang),
  };
}

export function calculateMorningLock(
  cycle: BudgetCycle,
  allTxs: Transaction[],
  today: string
) {
  // Include all prior-day transactions PLUS any income or balance sync logged for today
  // so same-day income and day-one balance syncs update the morning limit immediately.
  const morningTxs = allTxs.filter(
    (tx) =>
      tx.effectiveDate < today ||
      (tx.effectiveDate === today &&
        (tx.type === 'income' || tx.type === 'sync_adjustment'))
  );
  const { spendableTotal } = computeBalances(cycle, morningTxs);
  const remainingDays = daysBetweenInclusive(today, cycle.endDate);
  const lockedAllowance = Math.max(0, Math.floor(spendableTotal / remainingDays));

  return {
    startOfDayTotal: spendableTotal,
    lockedAllowance,
    remainingDays,
  };
}
