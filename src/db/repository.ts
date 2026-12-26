import {
  db,
  DEFAULT_TAGS,
  type Account,
  type AppSettings,
  type BudgetCycle,
  type DailySnapshot,
  type Transaction,
  type TxType,
} from './schema';
import {
  calculateMorningLock,
  computeBalances,
  getLocalDateString,
  getTransactionAccountDeltas,
  getTransactionTags,
  isValidIsoDate,
  MAX_SAFE_AMOUNT,
  normalizeTagList,
  roundCurrency,
} from '../logic/allowance';

const VALID_ACCOUNTS = new Set<Account>(['on_hand', 'bank']);
const VALID_TX_TYPES = new Set<TxType>([
  'spend',
  'transfer',
  'income',
  'sync_adjustment',
]);

function isFiniteNumber(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val);
}

function clampSafeAmount(val: number): number {
  if (!isFiniteNumber(val)) return 0;
  return Math.min(MAX_SAFE_AMOUNT, Math.max(0, roundCurrency(val)));
}

function resolveTxTags(
  data: Pick<Transaction, 'type' | 'tag' | 'tags'>
): string[] | undefined {
  if (data.type === 'transfer') return undefined;
  const cleaned = getTransactionTags(data);
  return cleaned.length > 0 ? cleaned : undefined;
}

function canonicalizeTransaction(tx: Transaction): Transaction {
  const next: Transaction = { ...tx };
  const resolvedTags = resolveTxTags(tx);
  if (resolvedTags) {
    next.tags = resolvedTags;
  } else {
    delete next.tags;
  }
  delete next.tag;
  if (next.type !== 'transfer') delete next.toAccount;
  if (!next.note?.trim()) delete next.note;
  else next.note = next.note.trim();
  return next;
}

function assertValidTransactionFields(
  data: Pick<
    Transaction,
    'type' | 'amount' | 'account' | 'toAccount' | 'effectiveDate'
  >
): number {
  if (!VALID_TX_TYPES.has(data.type)) {
    throw new Error('Invalid transaction type.');
  }
  if (!VALID_ACCOUNTS.has(data.account)) {
    throw new Error('Invalid account.');
  }
  if (!isValidIsoDate(data.effectiveDate)) {
    throw new Error('Enter a valid date.');
  }
  const normalizedAmount = roundCurrency(data.amount);
  if (!isFiniteNumber(normalizedAmount) || normalizedAmount <= 0) {
    throw new Error('Enter a valid amount greater than ฿0.');
  }
  if (normalizedAmount > MAX_SAFE_AMOUNT) {
    throw new Error('Amount exceeds maximum supported limit.');
  }
  if (data.type === 'transfer') {
    if (
      !data.toAccount ||
      !VALID_ACCOUNTS.has(data.toAccount) ||
      data.toAccount === data.account
    ) {
      throw new Error('Transfer requires a different destination account.');
    }
  }
  return normalizedAmount;
}

function buildUpdatedTransaction(
  existing: Transaction,
  updates: Omit<Transaction, 'id' | 'cycleId' | 'createdAt'>,
  normalizedAmount: number,
  preserveAttribution: boolean
): Transaction {
  const isTransfer = updates.type === 'transfer';
  const next: Transaction = {
    id: existing.id,
    cycleId: existing.cycleId,
    type: updates.type,
    amount: normalizedAmount,
    account: updates.account,
    effectiveDate: updates.effectiveDate,
    createdAt: existing.createdAt,
  };
  if (isTransfer && updates.toAccount) {
    next.toAccount = updates.toAccount;
  }
  if (updates.affectsBudget !== undefined) {
    next.affectsBudget = updates.affectsBudget;
  }
  const resolvedTags = resolveTxTags(updates);
  if (resolvedTags) {
    next.tags = resolvedTags;
  }
  const cleanedNote =
    typeof updates.note === 'string' && updates.note.trim()
      ? updates.note.trim()
      : undefined;
  if (cleanedNote) {
    next.note = cleanedNote;
  }
  if (existing.syncGroupId) {
    next.syncGroupId = existing.syncGroupId;
  }
  if (existing.syncResolved !== undefined) {
    next.syncResolved = existing.syncResolved;
  }
  if (preserveAttribution && existing.attributedFromSyncGroupId) {
    next.attributedFromSyncGroupId = existing.attributedFromSyncGroupId;
  }
  return next;
}

function assertSufficientBalance(
  cycle: BudgetCycle,
  existingTxs: Transaction[],
  candidate: Pick<Transaction, 'type' | 'amount' | 'account'>,
  excludeTxId?: string
) {
  if (candidate.type !== 'spend' && candidate.type !== 'transfer') {
    return;
  }
  const baseTxs = excludeTxId
    ? existingTxs.filter((t) => t.id !== excludeTxId)
    : existingTxs;
  const balances = computeBalances(cycle, baseTxs);
  const available =
    candidate.account === 'on_hand' ? balances.onHand : balances.bank;
  const amount = roundCurrency(candidate.amount);

  if (amount > available) {
    const label =
      candidate.account === 'on_hand' ? 'On-Hand Cash' : 'Bank Account';
    throw new Error(
      `Insufficient ${label} balance (฿${available.toLocaleString()} available).`
    );
  }
}

function assertValidResultingBalances(
  cycle: BudgetCycle,
  beforeTxs: Transaction[],
  afterTxs: Transaction[]
) {
  const before = computeBalances(cycle, beforeTxs);
  const after = computeBalances(cycle, afterTxs);

  if (after.onHand < 0 && after.onHand < before.onHand) {
    throw new Error(
      `Insufficient On-Hand Cash balance (฿${Math.max(0, before.onHand).toLocaleString()} available).`
    );
  }
  if (after.bank < 0 && after.bank < before.bank) {
    throw new Error(
      `Insufficient Bank Account balance (฿${Math.max(0, before.bank).toLocaleString()} available).`
    );
  }
}

function affectsMorningLock(tx: Pick<Transaction, 'effectiveDate' | 'type'>, today: string): boolean {
  return (
    tx.effectiveDate < today ||
    tx.type === 'income' ||
    tx.type === 'sync_adjustment'
  );
}

export async function refreshTodaySnapshot(cycle: BudgetCycle) {
  await db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    const today = getLocalDateString();
    const txs = await db.transactions
      .where('cycleId')
      .equals(cycle.id)
      .toArray();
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
  });
}

export async function addTransaction(
  cycle: BudgetCycle,
  data: Omit<Transaction, 'id' | 'cycleId' | 'createdAt'>
): Promise<string> {
  return db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    const existingTxs = await db.transactions
      .where('cycleId')
      .equals(cycle.id)
      .toArray();
    const normalizedAmount = assertValidTransactionFields(data);
    assertSufficientBalance(cycle, existingTxs, {
      type: data.type,
      amount: normalizedAmount,
      account: data.account,
    });

    const id = crypto.randomUUID();
    const newTx = canonicalizeTransaction({
      ...data,
      amount: normalizedAmount,
      id,
      cycleId: cycle.id,
      createdAt: Date.now(),
    });
    assertValidResultingBalances(cycle, existingTxs, [...existingTxs, newTx]);

    await db.transactions.add(newTx);

    const today = getLocalDateString();
    if (affectsMorningLock(newTx, today)) {
      await refreshTodaySnapshot(cycle);
    }
    return id;
  });
}

export async function addTransactions(
  cycle: BudgetCycle,
  entries: Array<Omit<Transaction, 'id' | 'cycleId' | 'createdAt'>>
): Promise<string[]> {
  if (entries.length === 0) return [];
  return db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    const existingTxs = await db.transactions
      .where('cycleId')
      .equals(cycle.id)
      .toArray();

    const baseCreatedAt = Date.now();
    const newTxs: Transaction[] = entries.map((entry, idx) => {
      const normalizedAmount = assertValidTransactionFields(entry);
      return canonicalizeTransaction({
        ...entry,
        amount: normalizedAmount,
        id: crypto.randomUUID(),
        cycleId: cycle.id,
        createdAt: baseCreatedAt + idx,
      });
    });

    assertValidResultingBalances(cycle, existingTxs, [...existingTxs, ...newTxs]);

    await db.transactions.bulkAdd(newTxs);

    const today = getLocalDateString();
    if (newTxs.some((tx) => affectsMorningLock(tx, today))) {
      await refreshTodaySnapshot(cycle);
    }
    return newTxs.map((tx) => tx.id);
  });
}

export async function deleteTransactions(
  cycle: BudgetCycle,
  txIds: string[]
): Promise<void> {
  if (txIds.length === 0) return;
  await db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    const existing = await db.transactions.bulkGet(txIds);
    const toDelete = existing.filter(
      (tx): tx is Transaction => Boolean(tx && tx.cycleId === cycle.id)
    );
    if (toDelete.length === 0) return;
    await db.transactions.bulkDelete(toDelete.map((tx) => tx.id));
    const today = getLocalDateString();
    if (toDelete.some((tx) => affectsMorningLock(tx, today))) {
      await refreshTodaySnapshot(cycle);
    }
  });
}

async function applySyncGroupDelta(
  cycleId: string,
  syncGroupId: string,
  cashDeltaToAdd: number,
  bankDeltaToAdd: number,
  reopenIfRemaining: boolean,
  fallbackMeta: {
    effectiveDate: string;
    createdAt: number;
    affectsBudget: boolean;
  }
) {
  const allGroupRows = await db.transactions
    .where('syncGroupId')
    .equals(syncGroupId)
    .toArray();
  const groupRows = allGroupRows.filter(
    (r) => r.cycleId === cycleId && r.type === 'sync_adjustment'
  );

  const oldCashRow = groupRows.find((r) => r.account === 'on_hand');
  const oldBankRow = groupRows.find((r) => r.account === 'bank');

  const effectiveDate =
    groupRows[0]?.effectiveDate ?? fallbackMeta.effectiveDate;
  const createdAt = groupRows[0]?.createdAt ?? fallbackMeta.createdAt;
  const affectsBudget =
    groupRows.length > 0
      ? groupRows.some((r) => Boolean(r.affectsBudget))
      : fallbackMeta.affectsBudget;
  const syncResolved = reopenIfRemaining
    ? false
    : groupRows.length > 0
      ? groupRows.every((r) => Boolean(r.syncResolved))
      : false;

  const newCash = roundCurrency((oldCashRow?.amount ?? 0) + cashDeltaToAdd);
  const newBank = roundCurrency((oldBankRow?.amount ?? 0) + bankDeltaToAdd);

  if (newCash === 0) {
    if (oldCashRow) await db.transactions.delete(oldCashRow.id);
  } else if (oldCashRow) {
    await db.transactions.update(oldCashRow.id, {
      amount: newCash,
      affectsBudget,
      syncResolved,
    });
  } else {
    await db.transactions.add({
      id: crypto.randomUUID(),
      cycleId,
      type: 'sync_adjustment',
      amount: newCash,
      account: 'on_hand',
      affectsBudget,
      tags: ['Balance Sync'],
      effectiveDate,
      createdAt,
      syncGroupId,
      syncResolved,
    });
  }

  if (newBank === 0) {
    if (oldBankRow) await db.transactions.delete(oldBankRow.id);
  } else if (oldBankRow) {
    await db.transactions.update(oldBankRow.id, {
      amount: newBank,
      affectsBudget,
      syncResolved,
    });
  } else {
    await db.transactions.add({
      id: crypto.randomUUID(),
      cycleId,
      type: 'sync_adjustment',
      amount: newBank,
      account: 'bank',
      affectsBudget,
      tags: ['Balance Sync'],
      effectiveDate,
      createdAt,
      syncGroupId,
      syncResolved,
    });
  }
}

export async function updateTransaction(
  cycle: BudgetCycle,
  txId: string,
  updates: Omit<Transaction, 'id' | 'cycleId' | 'createdAt'>
) {
  await db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    const existing = await db.transactions.get(txId);
    if (!existing || existing.cycleId !== cycle.id) return;

    // 1. Grouped sync_adjustment update: keep affectsBudget synchronized across the pair
    if (existing.type === 'sync_adjustment' && existing.syncGroupId) {
      const normalizedAmount = roundCurrency(updates.amount);
      const updatedRecord = buildUpdatedTransaction(
        existing,
        { ...updates, type: 'sync_adjustment' },
        normalizedAmount,
        false
      );
      await db.transactions.put(updatedRecord);
      const siblings = await db.transactions
        .where('syncGroupId')
        .equals(existing.syncGroupId)
        .toArray();
      for (const row of siblings) {
        if (row.cycleId === cycle.id && row.type === 'sync_adjustment') {
          await db.transactions.update(row.id, {
            affectsBudget: Boolean(updates.affectsBudget),
          });
        }
      }
      await refreshTodaySnapshot(cycle);
      return;
    }

    const normalizedAmount =
      updates.type === 'sync_adjustment'
        ? roundCurrency(updates.amount)
        : assertValidTransactionFields(updates);

    // 2. Updating a transaction attributed from a sync group: adjust sync group inversely so live balances stay locked
    if (existing.attributedFromSyncGroupId) {
      const oldDeltas = getTransactionAccountDeltas(existing);
      const newDeltas = getTransactionAccountDeltas({
        type: updates.type,
        amount: normalizedAmount,
        account: updates.account,
        toAccount: updates.toAccount,
      });

      const updatedRecord = buildUpdatedTransaction(
        existing,
        updates,
        normalizedAmount,
        true
      );
      await db.transactions.put(updatedRecord);

      await applySyncGroupDelta(
        cycle.id,
        existing.attributedFromSyncGroupId,
        roundCurrency(oldDeltas.cashDelta - newDeltas.cashDelta),
        roundCurrency(oldDeltas.bankDelta - newDeltas.bankDelta),
        false,
        {
          effectiveDate: existing.effectiveDate,
          createdAt: existing.createdAt,
          affectsBudget: true,
        }
      );

      await refreshTodaySnapshot(cycle);
      return;
    }

    // 3. Standard transaction update
    const existingTxs = await db.transactions
      .where('cycleId')
      .equals(cycle.id)
      .toArray();
    assertSufficientBalance(
      cycle,
      existingTxs,
      {
        type: updates.type,
        amount: normalizedAmount,
        account: updates.account,
      },
      txId
    );

    const updatedTx = buildUpdatedTransaction(
      existing,
      updates,
      normalizedAmount,
      false
    );
    const afterTxs = existingTxs.map((t) => (t.id === txId ? updatedTx : t));
    assertValidResultingBalances(cycle, existingTxs, afterTxs);

    const today = getLocalDateString();
    const shouldRefreshLock =
      affectsMorningLock(existing, today) ||
      affectsMorningLock(updatedTx, today);

    await db.transactions.put(updatedTx);

    if (shouldRefreshLock) {
      await refreshTodaySnapshot(cycle);
    }
  });
}

export async function deleteTransaction(
  cycle: BudgetCycle,
  txId: string
): Promise<Transaction | undefined> {
  return db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    const tx = await db.transactions.get(txId);
    if (!tx || tx.cycleId !== cycle.id) return undefined;

    await db.transactions.delete(txId);

    if (tx.attributedFromSyncGroupId) {
      const deltas = getTransactionAccountDeltas(tx);
      await applySyncGroupDelta(
        cycle.id,
        tx.attributedFromSyncGroupId,
        deltas.cashDelta,
        deltas.bankDelta,
        true,
        {
          effectiveDate: tx.effectiveDate,
          createdAt: tx.createdAt,
          affectsBudget: true,
        }
      );
      await refreshTodaySnapshot(cycle);
      return tx;
    }

    const today = getLocalDateString();
    if (affectsMorningLock(tx, today)) {
      await refreshTodaySnapshot(cycle);
    }
    return tx;
  });
}

export async function restoreTransaction(
  cycle: BudgetCycle,
  tx: Transaction
) {
  await db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    const existing = await db.transactions.get(tx.id);
    const normalizedAmount = roundCurrency(tx.amount);
    const normalizedTx = canonicalizeTransaction({
      ...tx,
      amount: normalizedAmount,
    });

    if (normalizedTx.type === 'sync_adjustment' && normalizedTx.syncGroupId) {
      await db.transactions.put(normalizedTx);
      const siblings = await db.transactions
        .where('syncGroupId')
        .equals(normalizedTx.syncGroupId)
        .toArray();
      for (const row of siblings) {
        if (row.cycleId === cycle.id && row.type === 'sync_adjustment') {
          await db.transactions.update(row.id, {
            affectsBudget: Boolean(normalizedTx.affectsBudget),
          });
        }
      }
      await refreshTodaySnapshot(cycle);
      return;
    }

    if (normalizedTx.attributedFromSyncGroupId) {
      const existingDeltas = existing
        ? getTransactionAccountDeltas(existing)
        : { cashDelta: 0, bankDelta: 0 };
      const restoredDeltas = getTransactionAccountDeltas(normalizedTx);

      await db.transactions.put(normalizedTx);
      await applySyncGroupDelta(
        cycle.id,
        normalizedTx.attributedFromSyncGroupId,
        roundCurrency(existingDeltas.cashDelta - restoredDeltas.cashDelta),
        roundCurrency(existingDeltas.bankDelta - restoredDeltas.bankDelta),
        false,
        {
          effectiveDate: normalizedTx.effectiveDate,
          createdAt: normalizedTx.createdAt,
          affectsBudget: true,
        }
      );
      await refreshTodaySnapshot(cycle);
      return;
    }

    const existingTxs = await db.transactions
      .where('cycleId')
      .equals(cycle.id)
      .toArray();

    assertSufficientBalance(
      cycle,
      existingTxs,
      {
        type: normalizedTx.type,
        amount: normalizedTx.amount,
        account: normalizedTx.account,
      },
      normalizedTx.id
    );

    const afterTxs = [
      ...existingTxs.filter((t) => t.id !== normalizedTx.id),
      normalizedTx,
    ];
    assertValidResultingBalances(cycle, existingTxs, afterTxs);

    await db.transactions.put(normalizedTx);
    const today = getLocalDateString();
    if (
      affectsMorningLock(normalizedTx, today) ||
      (existing !== undefined && affectsMorningLock(existing, today))
    ) {
      await refreshTodaySnapshot(cycle);
    }
  });
}

export async function syncActualBalances(
  cycle: BudgetCycle,
  actualOnHand: number,
  actualBank: number,
  deductMissingFromBudget: boolean
): Promise<string | null> {
  return db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    const safeOnHand = clampSafeAmount(actualOnHand);
    const safeBank = clampSafeAmount(actualBank);

    const txs = await db.transactions
      .where('cycleId')
      .equals(cycle.id)
      .toArray();
    const current = computeBalances(cycle, txs);
    const yesterday = getLocalDateString(-1);
    const effectiveDate =
      yesterday < cycle.startDate ? cycle.startDate : yesterday;

    const diffOnHand = roundCurrency(safeOnHand - current.onHand);
    const diffBank = roundCurrency(safeBank - current.bank);

    if (diffOnHand === 0 && diffBank === 0) {
      return null;
    }

    const syncGroupId = crypto.randomUUID();
    const createdAt = Date.now();

    if (diffOnHand !== 0) {
      await db.transactions.add({
        id: crypto.randomUUID(),
        cycleId: cycle.id,
        type: 'sync_adjustment',
        amount: diffOnHand,
        account: 'on_hand',
        affectsBudget: deductMissingFromBudget,
        tags: ['Balance Sync'],
        effectiveDate,
        createdAt,
        syncGroupId,
        syncResolved: false,
      });
    }

    if (diffBank !== 0) {
      await db.transactions.add({
        id: crypto.randomUUID(),
        cycleId: cycle.id,
        type: 'sync_adjustment',
        amount: diffBank,
        account: 'bank',
        affectsBudget: deductMissingFromBudget,
        tags: ['Balance Sync'],
        effectiveDate,
        createdAt,
        syncGroupId,
        syncResolved: false,
      });
    }

    await refreshTodaySnapshot(cycle);
    return syncGroupId;
  });
}

export async function deleteSyncGroup(
  cycle: BudgetCycle,
  syncGroupId: string
): Promise<void> {
  await db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    const rows = await db.transactions
      .where('syncGroupId')
      .equals(syncGroupId)
      .toArray();
    for (const row of rows) {
      if (row.cycleId === cycle.id) {
        await db.transactions.delete(row.id);
      }
    }
    await refreshTodaySnapshot(cycle);
  });
}

export async function resolveSyncDiscrepancy(
  cycle: BudgetCycle,
  syncGroupId: string,
  resolved = true
): Promise<() => Promise<void>> {
  let previousRows: Transaction[] = [];
  await db.transaction('rw', db.transactions, async () => {
    const rows = await db.transactions
      .where('syncGroupId')
      .equals(syncGroupId)
      .toArray();
    previousRows = rows
      .filter((r) => r.cycleId === cycle.id && r.type === 'sync_adjustment')
      .map((r) => ({ ...r }));
    for (const row of previousRows) {
      await db.transactions.update(row.id, { syncResolved: resolved });
    }
  });

  return async () => {
    await db.transaction('rw', db.transactions, async () => {
      for (const prev of previousRows) {
        await db.transactions.update(prev.id, {
          syncResolved: prev.syncResolved,
        });
      }
    });
  };
}

export async function attributeSyncDiscrepancy(
  cycle: BudgetCycle,
  syncGroupId: string,
  data: Omit<
    Transaction,
    | 'id'
    | 'cycleId'
    | 'createdAt'
    | 'syncGroupId'
    | 'syncResolved'
    | 'attributedFromSyncGroupId'
  >
): Promise<{ txId: string; undo: () => Promise<void> }> {
  if (data.type === 'sync_adjustment') {
    throw new Error('Cannot attribute a sync adjustment directly.');
  }
  const normalizedAmount = assertValidTransactionFields(data);

  let createdTxId = '';
  let previousGroupRows: Transaction[] = [];

  await db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    const allGroupRows = await db.transactions
      .where('syncGroupId')
      .equals(syncGroupId)
      .toArray();
    previousGroupRows = allGroupRows
      .filter((r) => r.cycleId === cycle.id && r.type === 'sync_adjustment')
      .map((r) => ({ ...r }));

    if (previousGroupRows.length === 0) {
      throw new Error('This sync discrepancy has already been resolved.');
    }

    const deltas = getTransactionAccountDeltas({
      type: data.type,
      amount: normalizedAmount,
      account: data.account,
      toAccount: data.toAccount,
    });

    await applySyncGroupDelta(
      cycle.id,
      syncGroupId,
      -deltas.cashDelta,
      -deltas.bankDelta,
      false,
      {
        effectiveDate: previousGroupRows[0].effectiveDate,
        createdAt: previousGroupRows[0].createdAt,
        affectsBudget: previousGroupRows.some((r) => Boolean(r.affectsBudget)),
      }
    );

    createdTxId = crypto.randomUUID();
    await db.transactions.add(
      canonicalizeTransaction({
        ...data,
        amount: normalizedAmount,
        id: createdTxId,
        cycleId: cycle.id,
        createdAt: Date.now(),
        attributedFromSyncGroupId: syncGroupId,
      })
    );

    await refreshTodaySnapshot(cycle);
  });

  const undo = async () => {
    await db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
      await db.transactions.delete(createdTxId);
      const currentGroupRows = await db.transactions
        .where('syncGroupId')
        .equals(syncGroupId)
        .toArray();
      for (const row of currentGroupRows) {
        if (row.cycleId === cycle.id && row.type === 'sync_adjustment') {
          await db.transactions.delete(row.id);
        }
      }
      if (previousGroupRows.length > 0) {
        await db.transactions.bulkPut(previousGroupRows);
      }
      await refreshTodaySnapshot(cycle);
    });
  };

  return { txId: createdTxId, undo };
}

export async function updateCycleConfig(
  cycleId: string,
  updates: Pick<BudgetCycle, 'totalBudget' | 'endDate' | 'bufferPercent'> & {
    startDate?: string;
  }
) {
  await db.transaction(
    'rw',
    db.cycles,
    db.transactions,
    db.dailySnapshots,
    async () => {
      const existing = await db.cycles.get(cycleId);
      if (!existing) return;

      const today = getLocalDateString();
      const rawStart =
        updates.startDate && isValidIsoDate(updates.startDate)
          ? updates.startDate
          : existing.startDate;
      const safeStart = rawStart > today ? today : rawStart;
      const rawEnd = isValidIsoDate(updates.endDate)
        ? updates.endDate
        : existing.endDate;
      const safeEnd = rawEnd < safeStart ? safeStart : rawEnd;

      await db.cycles.update(cycleId, {
        ...updates,
        startDate: safeStart,
        endDate: safeEnd,
        bufferPercent: Math.min(100, Math.max(0, updates.bufferPercent)),
        totalBudget: clampSafeAmount(updates.totalBudget),
      });
      const updated = await db.cycles.get(cycleId);
      if (updated) {
        await refreshTodaySnapshot(updated);
      }
    }
  );
}

export async function startNewCycle(
  currentCycle: BudgetCycle | null,
  params: {
    totalBudget: number;
    startDate?: string;
    endDate: string;
    initialOnHand: number;
    initialBank: number;
    bufferPercent: number;
  }
) {
  await db.transaction(
    'rw',
    db.cycles,
    db.transactions,
    db.dailySnapshots,
    async () => {
      if (currentCycle) {
        await db.cycles.update(currentCycle.id, { status: 'closed' });
      }
      await db.cycles
        .where('status')
        .equals('active')
        .modify({ status: 'closed' });

      const today = getLocalDateString();
      const rawStart =
        params.startDate && isValidIsoDate(params.startDate)
          ? params.startDate
          : today;
      const startDay = rawStart > today ? today : rawStart;
      const endDay = params.endDate < startDay ? startDay : params.endDate;

      const newCycle: BudgetCycle = {
        id: crypto.randomUUID(),
        startDate: startDay,
        endDate: endDay,
        totalBudget: clampSafeAmount(params.totalBudget),
        initialOnHand: clampSafeAmount(params.initialOnHand),
        initialBank: clampSafeAmount(params.initialBank),
        bufferPercent: Math.min(100, Math.max(0, params.bufferPercent)),
        status: 'active',
      };
      await db.cycles.add(newCycle);
      await refreshTodaySnapshot(newCycle);
    }
  );
}

export async function saveSettings(
  tags: string[],
  defaultAccount: Account
): Promise<void> {
  const cleanedTags = normalizeTagList(tags);
  const settings: AppSettings = {
    id: 'default',
    tags: cleanedTags.length > 0 ? cleanedTags : DEFAULT_TAGS,
    defaultAccount: VALID_ACCOUNTS.has(defaultAccount)
      ? defaultAccount
      : 'on_hand',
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
    {
      version: 4,
      exportedAt: new Date().toISOString(),
      cycles,
      transactions,
      dailySnapshots,
      settings,
    },
    null,
    2
  );
}

function validateAndNormalizeBackup(parsed: unknown): {
  cycles: BudgetCycle[];
  transactions: Transaction[];
  dailySnapshots: DailySnapshot[];
  settings: AppSettings[];
} {
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray((parsed as Record<string, unknown>).cycles) ||
    !Array.isArray((parsed as Record<string, unknown>).transactions)
  ) {
    throw new Error('Invalid backup file format.');
  }

  const raw = parsed as {
    cycles: unknown[];
    transactions: unknown[];
    dailySnapshots?: unknown;
    settings?: unknown;
  };

  if (
    raw.dailySnapshots !== undefined &&
    !Array.isArray(raw.dailySnapshots)
  ) {
    throw new Error('Invalid dailySnapshots in backup.');
  }
  if (raw.settings !== undefined && !Array.isArray(raw.settings)) {
    throw new Error('Invalid settings in backup.');
  }

  const cycleIds = new Set<string>();
  let activeCount = 0;
  const cycles: BudgetCycle[] = raw.cycles.map((item) => {
    if (!item || typeof item !== 'object') {
      throw new Error('Invalid cycle record.');
    }
    const c = item as Record<string, unknown>;
    if (typeof c.id !== 'string' || !c.id.trim() || cycleIds.has(c.id)) {
      throw new Error('Invalid or duplicate cycle id.');
    }
    if (!isValidIsoDate(c.startDate) || !isValidIsoDate(c.endDate)) {
      throw new Error('Invalid cycle startDate or endDate.');
    }
    if (c.startDate > c.endDate) {
      throw new Error('Cycle startDate cannot be after endDate.');
    }
    if (
      !isFiniteNumber(c.initialOnHand) ||
      !isFiniteNumber(c.initialBank) ||
      Math.abs(c.initialOnHand) > MAX_SAFE_AMOUNT ||
      Math.abs(c.initialBank) > MAX_SAFE_AMOUNT
    ) {
      throw new Error('Invalid cycle initial balances.');
    }
    if (
      c.totalBudget !== undefined &&
      (!isFiniteNumber(c.totalBudget) ||
        c.totalBudget < 0 ||
        c.totalBudget > MAX_SAFE_AMOUNT)
    ) {
      throw new Error('Invalid cycle totalBudget.');
    }
    const fallbackBudget = roundCurrency(c.initialOnHand + c.initialBank);
    if (c.totalBudget === undefined && fallbackBudget < 0) {
      throw new Error('Invalid legacy cycle budget.');
    }
    const bufferPercent =
      c.bufferPercent === undefined ? 0 : c.bufferPercent;
    if (
      !isFiniteNumber(bufferPercent) ||
      bufferPercent < 0 ||
      bufferPercent > 100
    ) {
      throw new Error('Invalid cycle bufferPercent.');
    }
    if (c.status !== 'active' && c.status !== 'closed') {
      throw new Error('Invalid cycle status.');
    }
    if (c.status === 'active') {
      activeCount += 1;
      if (activeCount > 1) {
        throw new Error('Backup cannot contain multiple active cycles.');
      }
    }

    cycleIds.add(c.id);
    return {
      id: c.id,
      startDate: c.startDate,
      endDate: c.endDate,
      totalBudget:
        c.totalBudget !== undefined
          ? roundCurrency(c.totalBudget)
          : fallbackBudget,
      initialOnHand: roundCurrency(c.initialOnHand),
      initialBank: roundCurrency(c.initialBank),
      bufferPercent,
      status: c.status,
    };
  });

  const txIds = new Set<string>();
  const transactions: Transaction[] = raw.transactions.map((item) => {
    if (!item || typeof item !== 'object') {
      throw new Error('Invalid transaction record.');
    }
    const t = item as Record<string, unknown>;
    if (typeof t.id !== 'string' || !t.id.trim() || txIds.has(t.id)) {
      throw new Error('Invalid or duplicate transaction id.');
    }
    if (
      typeof t.cycleId !== 'string' ||
      !t.cycleId.trim() ||
      !cycleIds.has(t.cycleId)
    ) {
      throw new Error('Transaction references unknown cycle.');
    }
    if (typeof t.type !== 'string' || !VALID_TX_TYPES.has(t.type as TxType)) {
      throw new Error('Invalid transaction type.');
    }
    const txType = t.type as TxType;
    if (
      !isFiniteNumber(t.amount) ||
      t.amount === 0 ||
      Math.abs(t.amount) > MAX_SAFE_AMOUNT
    ) {
      throw new Error('Invalid transaction amount.');
    }
    if (txType !== 'sync_adjustment' && t.amount <= 0) {
      throw new Error('Transaction amount must be positive.');
    }
    if (
      typeof t.account !== 'string' ||
      !VALID_ACCOUNTS.has(t.account as Account)
    ) {
      throw new Error('Invalid transaction account.');
    }
    if (
      t.toAccount !== undefined &&
      (typeof t.toAccount !== 'string' ||
        !VALID_ACCOUNTS.has(t.toAccount as Account))
    ) {
      throw new Error('Invalid transaction toAccount.');
    }
    if (
      txType === 'transfer' &&
      (!t.toAccount || t.toAccount === t.account)
    ) {
      throw new Error('Transfer transaction has invalid destination account.');
    }
    if (!isValidIsoDate(t.effectiveDate)) {
      throw new Error('Invalid transaction effectiveDate.');
    }
    if (!isFiniteNumber(t.createdAt)) {
      throw new Error('Invalid transaction createdAt.');
    }
    if (
      t.syncGroupId !== undefined &&
      (typeof t.syncGroupId !== 'string' || !t.syncGroupId.trim())
    ) {
      throw new Error('Invalid transaction syncGroupId.');
    }
    if (t.syncResolved !== undefined && typeof t.syncResolved !== 'boolean') {
      throw new Error('Invalid transaction syncResolved.');
    }
    if (
      t.attributedFromSyncGroupId !== undefined &&
      (typeof t.attributedFromSyncGroupId !== 'string' ||
        !t.attributedFromSyncGroupId.trim())
    ) {
      throw new Error('Invalid transaction attributedFromSyncGroupId.');
    }

    if (
      t.tags !== undefined &&
      (!Array.isArray(t.tags) || !t.tags.every((item) => typeof item === 'string'))
    ) {
      throw new Error('Invalid transaction tags.');
    }
    const resolvedTags = resolveTxTags({
      type: txType,
      tags: Array.isArray(t.tags) ? (t.tags as string[]) : undefined,
      tag: typeof t.tag === 'string' ? t.tag : undefined,
    });

    txIds.add(t.id);
    const normalizedTx: Transaction = {
      id: t.id,
      cycleId: t.cycleId,
      type: txType,
      amount: roundCurrency(t.amount),
      account: t.account as Account,
      toAccount: t.toAccount as Account | undefined,
      affectsBudget:
        typeof t.affectsBudget === 'boolean'
          ? t.affectsBudget
          : txType === 'spend',
      note: typeof t.note === 'string' && t.note.trim() ? t.note.trim() : undefined,
      effectiveDate: t.effectiveDate,
      createdAt: t.createdAt,
      syncGroupId:
        typeof t.syncGroupId === 'string' ? t.syncGroupId.trim() : undefined,
      syncResolved:
        typeof t.syncResolved === 'boolean' ? t.syncResolved : undefined,
      attributedFromSyncGroupId:
        typeof t.attributedFromSyncGroupId === 'string'
          ? t.attributedFromSyncGroupId.trim()
          : undefined,
    };
    if (resolvedTags) {
      normalizedTx.tags = resolvedTags;
    }
    if (normalizedTx.type !== 'transfer') delete normalizedTx.toAccount;
    if (!normalizedTx.note) delete normalizedTx.note;
    if (!normalizedTx.syncGroupId) delete normalizedTx.syncGroupId;
    if (normalizedTx.syncResolved === undefined) delete normalizedTx.syncResolved;
    if (!normalizedTx.attributedFromSyncGroupId) {
      delete normalizedTx.attributedFromSyncGroupId;
    }
    return normalizedTx;
  });

  const snapDates = new Set<string>();
  const dailySnapshots: DailySnapshot[] = Array.isArray(raw.dailySnapshots)
    ? raw.dailySnapshots.map((item) => {
        if (!item || typeof item !== 'object') {
          throw new Error('Invalid dailySnapshot record.');
        }
        const s = item as Record<string, unknown>;
        if (!isValidIsoDate(s.date) || snapDates.has(s.date)) {
          throw new Error('Invalid or duplicate dailySnapshot date.');
        }
        if (
          typeof s.cycleId !== 'string' ||
          !s.cycleId.trim() ||
          !cycleIds.has(s.cycleId)
        ) {
          throw new Error('Daily snapshot references unknown cycle.');
        }
        if (
          !isFiniteNumber(s.startOfDayTotal) ||
          !isFiniteNumber(s.lockedAllowance)
        ) {
          throw new Error('Invalid dailySnapshot amounts.');
        }
        snapDates.add(s.date);
        return {
          date: s.date,
          cycleId: s.cycleId,
          startOfDayTotal: roundCurrency(s.startOfDayTotal),
          lockedAllowance: Math.max(0, Math.floor(s.lockedAllowance)),
        };
      })
    : [];

  const settings: AppSettings[] = Array.isArray(raw.settings)
    ? raw.settings.map((item) => {
        if (!item || typeof item !== 'object') {
          throw new Error('Invalid settings record.');
        }
        const st = item as Record<string, unknown>;
        if (st.id !== 'default') {
          throw new Error('Invalid settings id.');
        }
        if (
          !Array.isArray(st.tags) ||
          !st.tags.every((tag) => typeof tag === 'string' && tag.trim())
        ) {
          throw new Error('Invalid settings tags.');
        }
        if (
          typeof st.defaultAccount !== 'string' ||
          !VALID_ACCOUNTS.has(st.defaultAccount as Account)
        ) {
          throw new Error('Invalid settings defaultAccount.');
        }
        const dedupedTags = normalizeTagList(st.tags as string[]);
        return {
          id: 'default',
          tags: dedupedTags.length > 0 ? dedupedTags : DEFAULT_TAGS,
          defaultAccount: st.defaultAccount as Account,
        };
      })
    : [];

  return { cycles, transactions, dailySnapshots, settings };
}

export async function importBackupJSON(rawJson: string): Promise<void> {
  const parsed = JSON.parse(rawJson);
  const validated = validateAndNormalizeBackup(parsed);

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

      await db.cycles.bulkAdd(validated.cycles);
      await db.transactions.bulkAdd(validated.transactions);
      if (validated.dailySnapshots.length > 0) {
        await db.dailySnapshots.bulkAdd(validated.dailySnapshots);
      }
      if (validated.settings.length > 0) {
        await db.settings.bulkAdd(validated.settings);
      }

      const active = await db.cycles.where('status').equals('active').first();
      if (active) {
        await refreshTodaySnapshot(active);
      }
    }
  );
}

export async function clearCycleTransactions(cycle: BudgetCycle): Promise<void> {
  await db.transaction('rw', db.transactions, db.dailySnapshots, async () => {
    await db.transactions.where('cycleId').equals(cycle.id).delete();
    await db.dailySnapshots.where('cycleId').equals(cycle.id).delete();
    await refreshTodaySnapshot(cycle);
  });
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
