import {
  type BudgetCycle,
  type SyncDiscrepancyGroup,
  type Transaction,
} from '../db/schema';

export const MAX_SAFE_AMOUNT = 1_000_000_000;

export function normalizeTagList(raw: unknown): string[] {
  const candidates: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? [raw]
      : [];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const item of candidates) {
    if (typeof item !== 'string') continue;
    const trimmed = item.replace(/\s+/g, ' ').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(trimmed);
  }
  return cleaned;
}

export function getTransactionTags(
  tx: Pick<Transaction, 'tag' | 'tags'>
): string[] {
  const combined: unknown[] = [];
  if (Array.isArray(tx.tags)) combined.push(...tx.tags);
  if (typeof tx.tag === 'string') combined.push(tx.tag);
  return normalizeTagList(combined);
}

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
  if (!isValidIsoDate(isoDate)) {
    return getLocalDateString(offsetDays);
  }
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(y, m - 1, d, 12, 0, 0);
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

export function getTransactionAccountDeltas(
  tx: Pick<Transaction, 'type' | 'amount' | 'account' | 'toAccount'>
): { cashDelta: number; bankDelta: number } {
  const amtSatang = toSatang(tx.amount);
  let cashSatang = 0;
  let bankSatang = 0;

  if (tx.type === 'spend') {
    if (tx.account === 'on_hand') cashSatang -= amtSatang;
    else bankSatang -= amtSatang;
  } else if (tx.type === 'income' || tx.type === 'sync_adjustment') {
    if (tx.account === 'on_hand') cashSatang += amtSatang;
    else bankSatang += amtSatang;
  } else if (tx.type === 'transfer' && tx.toAccount) {
    if (tx.account === 'on_hand' && tx.toAccount === 'bank') {
      cashSatang -= amtSatang;
      bankSatang += amtSatang;
    } else if (tx.account === 'bank' && tx.toAccount === 'on_hand') {
      bankSatang -= amtSatang;
      cashSatang += amtSatang;
    }
  }

  return {
    cashDelta: fromSatang(cashSatang),
    bankDelta: fromSatang(bankSatang),
  };
}

export function deriveSyncDiscrepancyGroups(
  txs: Transaction[]
): SyncDiscrepancyGroup[] {
  const groups = new Map<
    string,
    {
      syncGroupId: string;
      cycleId: string;
      effectiveDate: string;
      createdAt: number;
      cashSatang: number;
      bankSatang: number;
      deductMissingFromBudget: boolean;
      allRowsResolved: boolean;
    }
  >();

  for (const tx of txs) {
    if (tx.type !== 'sync_adjustment' || !tx.syncGroupId) continue;
    const amtSatang = toSatang(tx.amount);
    const existing = groups.get(tx.syncGroupId);
    if (!existing) {
      groups.set(tx.syncGroupId, {
        syncGroupId: tx.syncGroupId,
        cycleId: tx.cycleId,
        effectiveDate: tx.effectiveDate,
        createdAt: tx.createdAt,
        cashSatang: tx.account === 'on_hand' ? amtSatang : 0,
        bankSatang: tx.account === 'bank' ? amtSatang : 0,
        deductMissingFromBudget: Boolean(tx.affectsBudget),
        allRowsResolved: Boolean(tx.syncResolved),
      });
    } else {
      if (tx.account === 'on_hand') existing.cashSatang += amtSatang;
      else existing.bankSatang += amtSatang;
      if (tx.affectsBudget) existing.deductMissingFromBudget = true;
      if (!tx.syncResolved) existing.allRowsResolved = false;
      if (tx.createdAt > existing.createdAt) existing.createdAt = tx.createdAt;
      if (tx.effectiveDate > existing.effectiveDate) {
        existing.effectiveDate = tx.effectiveDate;
      }
    }
  }

  return Array.from(groups.values())
    .map((g) => {
      const netSatang = g.cashSatang + g.bankSatang;
      const netDeductionSatang =
        g.deductMissingFromBudget && netSatang < 0 ? -netSatang : 0;
      const isZero = g.cashSatang === 0 && g.bankSatang === 0;
      return {
        syncGroupId: g.syncGroupId,
        cycleId: g.cycleId,
        effectiveDate: g.effectiveDate,
        createdAt: g.createdAt,
        cashDiff: fromSatang(g.cashSatang),
        bankDiff: fromSatang(g.bankSatang),
        netDiff: fromSatang(netSatang),
        netBudgetDeduction: fromSatang(netDeductionSatang),
        deductMissingFromBudget: g.deductMissingFromBudget,
        resolved: isZero || g.allRowsResolved,
      };
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function computeSyncBudgetDeduction(txs: Transaction[]): number {
  let deductionSatang = 0;

  for (const tx of txs) {
    if (tx.type === 'sync_adjustment' && !tx.syncGroupId && tx.affectsBudget) {
      const amtSatang = toSatang(tx.amount);
      if (amtSatang < 0) {
        deductionSatang += -amtSatang;
      }
    }
  }

  for (const group of deriveSyncDiscrepancyGroups(txs)) {
    deductionSatang += toSatang(group.netBudgetDeduction);
  }

  return fromSatang(deductionSatang);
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

  const groupedSyncs = new Map<
    string,
    { netSatang: number; affectsBudget: boolean }
  >();

  for (const tx of txs) {
    const amtSatang = toSatang(tx.amount);
    if (tx.type === 'spend') {
      if (tx.account === 'on_hand') onHandSatang -= amtSatang;
      else bankSatang -= amtSatang;
      if (tx.affectsBudget !== false) {
        remainingBudgetSatang -= amtSatang;
      }
    } else if (tx.type === 'income') {
      if (tx.account === 'on_hand') onHandSatang += amtSatang;
      else bankSatang += amtSatang;
      if (tx.affectsBudget) {
        remainingBudgetSatang += amtSatang;
        if (amtSatang > 0) {
          extraBudgetIncomeSatang += amtSatang;
        }
      }
    } else if (tx.type === 'sync_adjustment') {
      if (tx.account === 'on_hand') onHandSatang += amtSatang;
      else bankSatang += amtSatang;

      if (tx.syncGroupId) {
        const curr = groupedSyncs.get(tx.syncGroupId);
        if (!curr) {
          groupedSyncs.set(tx.syncGroupId, {
            netSatang: amtSatang,
            affectsBudget: Boolean(tx.affectsBudget),
          });
        } else {
          curr.netSatang += amtSatang;
          if (tx.affectsBudget) curr.affectsBudget = true;
        }
      } else if (tx.affectsBudget && amtSatang < 0) {
        remainingBudgetSatang += amtSatang;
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

  for (const g of groupedSyncs.values()) {
    if (g.affectsBudget && g.netSatang < 0) {
      remainingBudgetSatang += g.netSatang;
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
