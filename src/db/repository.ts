import {
  db,
  DEFAULT_TAGS,
  type Account,
  type AppSettings,
  type BudgetCycle,
  type Transaction,
} from './schema';
import {
  calculateMorningLock,
  computeBalances,
  getLocalDateString,
} from '../logic/allowance';

export async function refreshTodaySnapshot(cycle: BudgetCycle) {
  const today = getLocalDateString();
  const txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
  const { startOfDayTotal, lockedAllowance } = calculateMorningLock(
    cycle,
    txs,
    today
  );

  await db.dailySnapshots.put({
    date: today,
    cycleId: cycle.id,
    startOfDayTotal,
    lockedAllowance,
  });
}

export async function addTransaction(
  cycle: BudgetCycle,
  data: Omit<Transaction, 'id' | 'cycleId' | 'createdAt'>
): Promise<string> {
  const id = crypto.randomUUID();
  await db.transactions.add({
    ...data,
    id,
    cycleId: cycle.id,
    createdAt: Date.now(),
  });

  if (data.effectiveDate < getLocalDateString()) {
    await refreshTodaySnapshot(cycle);
  }
  return id;
}

export async function updateTransaction(
  cycle: BudgetCycle,
  txId: string,
  updates: Omit<Transaction, 'id' | 'cycleId' | 'createdAt'>
) {
  const existing = await db.transactions.get(txId);
  if (!existing) return;

  const today = getLocalDateString();
  const affectsPast =
    existing.effectiveDate < today || updates.effectiveDate < today;

  await db.transactions.update(txId, updates);

  if (affectsPast) {
    await refreshTodaySnapshot(cycle);
  }
}

export async function deleteTransaction(
  cycle: BudgetCycle,
  txId: string
): Promise<Transaction | undefined> {
  const tx = await db.transactions.get(txId);
  if (!tx) return undefined;

  await db.transactions.delete(txId);
  if (tx.effectiveDate < getLocalDateString()) {
    await refreshTodaySnapshot(cycle);
  }
  return tx;
}

export async function restoreTransaction(
  cycle: BudgetCycle,
  tx: Transaction
) {
  await db.transactions.put(tx);
  if (tx.effectiveDate < getLocalDateString()) {
    await refreshTodaySnapshot(cycle);
  }
}

export async function syncActualBalances(
  cycle: BudgetCycle,
  actualOnHand: number,
  actualBank: number,
  deductMissingFromBudget: boolean
) {
  const txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
  const current = computeBalances(cycle, txs);
  const yesterday = getLocalDateString(-1);

  const diffOnHand = actualOnHand - current.onHand;
  const diffBank = actualBank - current.bank;

  if (diffOnHand !== 0) {
    await db.transactions.add({
      id: crypto.randomUUID(),
      cycleId: cycle.id,
      type: 'sync_adjustment',
      amount: diffOnHand,
      account: 'on_hand',
      affectsBudget: deductMissingFromBudget && diffOnHand < 0,
      tag: 'Balance Sync',
      effectiveDate: yesterday,
      createdAt: Date.now(),
    });
  }

  if (diffBank !== 0) {
    await db.transactions.add({
      id: crypto.randomUUID(),
      cycleId: cycle.id,
      type: 'sync_adjustment',
      amount: diffBank,
      account: 'bank',
      affectsBudget: deductMissingFromBudget && diffBank < 0,
      tag: 'Balance Sync',
      effectiveDate: yesterday,
      createdAt: Date.now(),
    });
  }

  await refreshTodaySnapshot(cycle);
}

export async function updateCycleConfig(
  cycleId: string,
  updates: Pick<BudgetCycle, 'totalBudget' | 'endDate' | 'bufferPercent'>
) {
  await db.cycles.update(cycleId, updates);
  const updated = await db.cycles.get(cycleId);
  if (updated) {
    await refreshTodaySnapshot(updated);
  }
}

export async function startNewCycle(
  currentCycle: BudgetCycle | null,
  params: {
    totalBudget: number;
    endDate: string;
    initialOnHand: number;
    initialBank: number;
    bufferPercent: number;
  }
) {
  if (currentCycle) {
    await db.cycles.update(currentCycle.id, { status: 'closed' });
  }
  const newCycle: BudgetCycle = {
    id: crypto.randomUUID(),
    startDate: getLocalDateString(),
    endDate: params.endDate,
    totalBudget: params.totalBudget,
    initialOnHand: params.initialOnHand,
    initialBank: params.initialBank,
    bufferPercent: params.bufferPercent,
    status: 'active',
  };
  await db.cycles.add(newCycle);
  await refreshTodaySnapshot(newCycle);
}

export async function saveSettings(
  tags: string[],
  defaultAccount: Account,
  readOnly = false
): Promise<void> {
  const settings: AppSettings = {
    id: 'default',
    tags: tags.length > 0 ? tags : DEFAULT_TAGS,
    defaultAccount,
    readOnly,
  };
  await db.settings.put(settings);
}

export async function exportBackupJSON(): Promise<string> {
  const [cycles, transactions, dailySnapshots, settings] = await Promise.all([
    db.cycles.toArray(),
    db.transactions.toArray(),
    db.dailySnapshots.toArray(),
    db.settings.toArray(),
  ]);
  return JSON.stringify(
    { version: 2, exportedAt: new Date().toISOString(), cycles, transactions, dailySnapshots, settings },
    null,
    2
  );
}

export async function importBackupJSON(rawJson: string): Promise<void> {
  const parsed = JSON.parse(rawJson);
  if (!Array.isArray(parsed.cycles) || !Array.isArray(parsed.transactions)) {
    throw new Error('Invalid backup file format.');
  }

  await db.transaction(
    'rw',
    db.cycles,
    db.transactions,
    db.dailySnapshots,
    db.settings,
    async () => {
      await db.cycles.clear();
      await db.transactions.clear();
      await db.dailySnapshots.clear();
      await db.settings.clear();

      await db.cycles.bulkAdd(parsed.cycles);
      await db.transactions.bulkAdd(parsed.transactions);
      if (Array.isArray(parsed.dailySnapshots)) {
        await db.dailySnapshots.bulkAdd(parsed.dailySnapshots);
      }
      if (Array.isArray(parsed.settings)) {
        await db.settings.bulkAdd(parsed.settings);
      }
    }
  );

  const active = await db.cycles.where('status').equals('active').first();
  if (active) {
    await refreshTodaySnapshot(active);
  }
}

export async function clearCycleTransactions(cycle: BudgetCycle): Promise<void> {
  await db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    await db.transactions.where('cycleId').equals(cycle.id).delete();
    await db.dailySnapshots.where('cycleId').equals(cycle.id).delete();
  });
  await refreshTodaySnapshot(cycle);
}

export async function factoryResetAllData(): Promise<void> {
  await db.transaction(
    'rw',
    db.cycles,
    db.transactions,
    db.dailySnapshots,
    db.settings,
    async () => {
      await db.cycles.clear();
      await db.transactions.clear();
      await db.dailySnapshots.clear();
      await db.settings.clear();
    }
  );
}