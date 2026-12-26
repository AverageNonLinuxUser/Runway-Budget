import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, DEFAULT_TAGS } from './schema';
import {
  addTransaction,
  attributeSyncDiscrepancy,
  clearCycleTransactions,
  deleteSyncGroup,
  deleteTransaction,
  exportBackupJSON,
  factoryResetAllData,
  importBackupJSON,
  resolveSyncDiscrepancy,
  restoreTransaction,
  saveSettings,
  startNewCycle,
  syncActualBalances,
  updateCycleConfig,
  updateTransaction,
} from './repository';
import {
  computeBalances,
  deriveSyncDiscrepancyGroups,
} from '../logic/allowance';

describe('repository integration', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 5, 10, 0, 0)); // 2026-12-05 local
    await factoryResetAllData();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function seedActiveCycle() {
    await startNewCycle(null, {
      totalBudget: 3000,
      endDate: '2026-12-14', // 10 days inclusive from 2026-12-05
      initialOnHand: 500,
      initialBank: 5000,
      bufferPercent: 0,
    });
    const cycle = await db.cycles.where('status').equals('active').first();
    if (!cycle) throw new Error('Expected active cycle');
    return cycle;
  }

  it('starts a new cycle, closes any prior active cycle, and creates today snapshot', async () => {
    const first = await seedActiveCycle();
    const snap = await db.dailySnapshots.get('2026-12-05');
    expect(snap?.lockedAllowance).toBe(300); // 3000 / 10 days

    await startNewCycle(first, {
      totalBudget: 2000,
      endDate: '2026-12-14',
      initialOnHand: 400,
      initialBank: 4000,
      bufferPercent: 10,
    });

    const closedFirst = await db.cycles.get(first.id);
    expect(closedFirst?.status).toBe('closed');

    const active = await db.cycles.where('status').equals('active').toArray();
    expect(active).toHaveLength(1);
    expect(active[0].totalBudget).toBe(2000);

    const updatedSnap = await db.dailySnapshots.get('2026-12-05');
    // 2000 - 10% buffer (200) = 1800 / 10 days = 180
    expect(updatedSnap?.lockedAllowance).toBe(180);
  });

  it('enforces sufficient account balances on add and update', async () => {
    const cycle = await seedActiveCycle();

    await expect(
      addTransaction(cycle, {
        type: 'spend',
        amount: 600, // exceeds 500 on_hand
        account: 'on_hand',
        affectsBudget: true,
        effectiveDate: '2026-12-05',
      })
    ).rejects.toThrow(/Insufficient On-Hand Cash balance/);

    const txId = await addTransaction(cycle, {
      type: 'spend',
      amount: 400,
      account: 'on_hand',
      affectsBudget: true,
      effectiveDate: '2026-12-05',
    });

    // Updating existing 400 spend to 450 should succeed (excludes own 400 first -> 500 available)
    await updateTransaction(cycle, txId, {
      type: 'spend',
      amount: 450,
      account: 'on_hand',
      affectsBudget: true,
      effectiveDate: '2026-12-05',
    });

    // Updating to 550 should fail
    await expect(
      updateTransaction(cycle, txId, {
        type: 'spend',
        amount: 550,
        account: 'on_hand',
        affectsBudget: true,
        effectiveDate: '2026-12-05',
      })
    ).rejects.toThrow(/Insufficient On-Hand Cash balance/);
  });

  it('keeps today morning lock stable on same-day spend, but refreshes on backdated spend or income', async () => {
    const cycle = await seedActiveCycle();

    await addTransaction(cycle, {
      type: 'spend',
      amount: 200,
      account: 'on_hand',
      affectsBudget: true,
      effectiveDate: '2026-12-05',
    });
    expect((await db.dailySnapshots.get('2026-12-05'))?.lockedAllowance).toBe(300);

    // Backdated spend reduces today's start-of-day pool from 3000 to 2500 -> 250/day
    const backdatedId = await addTransaction(cycle, {
      type: 'spend',
      amount: 500,
      account: 'bank',
      affectsBudget: true,
      effectiveDate: '2026-12-04',
    });
    expect((await db.dailySnapshots.get('2026-12-05'))?.lockedAllowance).toBe(250);

    // Deleting and restoring backdated spend updates and restores snapshot
    const deleted = await deleteTransaction(cycle, backdatedId);
    expect(deleted).toBeDefined();
    expect((await db.dailySnapshots.get('2026-12-05'))?.lockedAllowance).toBe(300);

    await restoreTransaction(cycle, deleted!);
    expect((await db.dailySnapshots.get('2026-12-05'))?.lockedAllowance).toBe(250);
  });

  it('clamps day-one balance syncs to cycle.startDate and updates morning lock immediately, while using yesterday on later days', async () => {
    const cycle = await seedActiveCycle(); // startDate is 2026-12-05 (today)
    await syncActualBalances(cycle, 200, 5100, true); // -300 cash + +100 bank -> Option A net -200 deducted

    const dayOneTxs = await db.transactions
      .where('cycleId')
      .equals(cycle.id)
      .toArray();
    expect(dayOneTxs).toHaveLength(2);
    expect(dayOneTxs.every((t) => t.effectiveDate === '2026-12-05')).toBe(true);

    const balances = computeBalances(cycle, dayOneTxs);
    expect(balances.onHand).toBe(200);
    expect(balances.bank).toBe(5100);
    expect(balances.remainingBudget).toBe(2800);

    // Day-one sync immediately updates today's locked allowance: 2800 / 10 days = 280
    expect((await db.dailySnapshots.get('2026-12-05'))?.lockedAllowance).toBe(
      280
    );

    // Advance clock to Day 2 (2026-12-06): sync should now stamp yesterday (2026-12-05)
    vi.setSystemTime(new Date(2026, 11, 6, 10, 0, 0));
    await syncActualBalances(cycle, 150, 5100, true); // another -50 cash
    const allTxs = await db.transactions
      .where('cycleId')
      .equals(cycle.id)
      .toArray();
    expect(allTxs).toHaveLength(3);
    expect(allTxs.every((t) => t.effectiveDate >= cycle.startDate)).toBe(true);
  });

  it('prevents negative balances during undo (restoreTransaction), income edits, and concurrent writes', async () => {
    const cycle = await seedActiveCycle(); // onHand: 500, bank: 5000

    // 1. Concurrent spend race against 500 on_hand: only one 400 spend can succeed
    const raceResults = await Promise.allSettled([
      addTransaction(cycle, {
        type: 'spend',
        amount: 400,
        account: 'on_hand',
        affectsBudget: true,
        effectiveDate: '2026-12-05',
      }),
      addTransaction(cycle, {
        type: 'spend',
        amount: 400,
        account: 'on_hand',
        affectsBudget: true,
        effectiveDate: '2026-12-05',
      }),
    ]);
    const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
    const rejected = raceResults.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // 2. Valid edit undo: edit the 400 spend to 450, then restore original 400 copy
    const firstSpendId = (fulfilled[0] as PromiseFulfilledResult<string>).value;
    const originalSpend = (await db.transactions.get(firstSpendId))!;
    await updateTransaction(cycle, firstSpendId, {
      type: 'spend',
      amount: 450,
      account: 'on_hand',
      affectsBudget: true,
      effectiveDate: '2026-12-05',
    });
    await restoreTransaction(cycle, originalSpend);
    expect((await db.transactions.get(firstSpendId))?.amount).toBe(400);

    // 3. Delete 400 spend (500 on_hand available again), spend 300 elsewhere, then try to undo delete (400 > 200)
    const deletedSpend = await deleteTransaction(cycle, firstSpendId);
    await addTransaction(cycle, {
      type: 'spend',
      amount: 300,
      account: 'on_hand',
      affectsBudget: true,
      effectiveDate: '2026-12-05',
    });
    await expect(restoreTransaction(cycle, deletedSpend!)).rejects.toThrow(
      /Insufficient On-Hand Cash balance/
    );

    // 4. Editing an income transaction down below already-spent funds must fail
    const incId = await addTransaction(cycle, {
      type: 'income',
      amount: 500, // brings on_hand from 200 to 700
      account: 'on_hand',
      affectsBudget: false,
      effectiveDate: '2026-12-05',
    });
    await addTransaction(cycle, {
      type: 'spend',
      amount: 600, // leaves 100 on_hand
      account: 'on_hand',
      affectsBudget: true,
      effectiveDate: '2026-12-05',
    });
    await expect(
      updateTransaction(cycle, incId, {
        type: 'income',
        amount: 200, // would reduce on_hand by 300 -> -200
        account: 'on_hand',
        affectsBudget: false,
        effectiveDate: '2026-12-05',
      })
    ).rejects.toThrow(/Insufficient On-Hand Cash balance/);
  });

  it('updates cycle config, saves settings, clears cycle transactions, and resets data', async () => {
    const cycle = await seedActiveCycle();
    await updateCycleConfig(cycle.id, {
      totalBudget: 4000,
      endDate: '2026-12-14',
      bufferPercent: 0,
    });
    expect((await db.dailySnapshots.get('2026-12-05'))?.lockedAllowance).toBe(400);

    await saveSettings([], 'bank');
    const savedSettings = await db.settings.get('default');
    expect(savedSettings?.tags).toEqual(DEFAULT_TAGS);
    expect(savedSettings?.defaultAccount).toBe('bank');

    await addTransaction(cycle, {
      type: 'spend',
      amount: 100,
      account: 'on_hand',
      affectsBudget: true,
      effectiveDate: '2026-12-05',
    });
    await clearCycleTransactions(cycle);
    expect(await db.transactions.count()).toBe(0);
  });

  it('exports and imports valid JSON backups and rejects corrupted backups atomically', async () => {
    const cycle = await seedActiveCycle();
    await addTransaction(cycle, {
      type: 'spend',
      amount: 125.5,
      account: 'on_hand',
      affectsBudget: true,
      tag: 'Food',
      note: 'Pad Kra Pao',
      effectiveDate: '2026-12-05',
    });
    await saveSettings(['Food', 'BTS'], 'bank');

    const backupJson = await exportBackupJSON();

    // Corrupt backup attempt must fail and preserve existing DB data
    const invalidBackup = JSON.stringify({
      version: 2,
      cycles: [
        { ...cycle, id: 'c1', status: 'active' },
        { ...cycle, id: 'c2', status: 'active' }, // duplicate active cycles invalid
      ],
      transactions: [],
    });
    await expect(importBackupJSON(invalidBackup)).rejects.toThrow(
      /multiple active cycles/
    );
    expect(await db.transactions.count()).toBe(1);

    // Wipe and restore clean backup
    await factoryResetAllData();
    expect(await db.cycles.count()).toBe(0);

    await importBackupJSON(backupJson);
    expect(await db.cycles.count()).toBe(1);
    expect(await db.transactions.count()).toBe(1);
    expect((await db.settings.get('default'))?.tags).toEqual(['Food', 'BTS']);
  });

  it('supports pre-cycle backdated spends without deducting from the new cycle budget and preserves affectsBudget=false across backup restore', async () => {
    const cycle = await seedActiveCycle(); // startDate: 2026-12-05, budget: 3000, onHand: 500, bank: 5000

    const txId = await addTransaction(cycle, {
      type: 'spend',
      amount: 200,
      account: 'on_hand',
      affectsBudget: false, // forgotten yesterday expense
      tag: 'Food',
      note: 'Yesterday dinner',
      effectiveDate: '2026-12-04',
    });

    const txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    const balances = computeBalances(cycle, txs);
    expect(balances.onHand).toBe(300);
    expect(balances.remainingBudget).toBe(3000);
    expect((await db.dailySnapshots.get('2026-12-05'))?.lockedAllowance).toBe(300);

    // Backup export + import preserves affectsBudget: false on spend
    const backup = await exportBackupJSON();
    await factoryResetAllData();
    await importBackupJSON(backup);

    const restored = await db.transactions.get(txId);
    expect(restored?.effectiveDate).toBe('2026-12-04');
    expect(restored?.affectsBudget).toBe(false);
    expect((await db.dailySnapshots.get('2026-12-05'))?.lockedAllowance).toBe(300);
  });

  it('allows setting and editing cycle startDate while clamping future startDate and endDate < startDate', async () => {
    // 1. Start a cycle with an explicit earlier startDate
    await startNewCycle(null, {
      totalBudget: 3000,
      startDate: '2026-12-01',
      endDate: '2026-12-14',
      initialOnHand: 500,
      initialBank: 5000,
      bufferPercent: 0,
    });
    const first = (await db.cycles.where('status').equals('active').first())!;
    expect(first.startDate).toBe('2026-12-01');

    // 2. Simulate accidentally starting a new cycle with a future startDate -> clamped to today (2026-12-05)
    await startNewCycle(first, {
      totalBudget: 3000,
      startDate: '2026-12-20',
      endDate: '2026-12-14',
      initialOnHand: 500,
      initialBank: 5000,
      bufferPercent: 0,
    });
    const accidental = (await db.cycles
      .where('status')
      .equals('active')
      .first())!;
    expect(accidental.startDate).toBe('2026-12-05');

    // 3. Edit startDate back to 2026-12-01 via updateCycleConfig
    await updateCycleConfig(accidental.id, {
      totalBudget: 3000,
      startDate: '2026-12-01',
      endDate: '2026-12-14',
      bufferPercent: 0,
    });
    const fixed = (await db.cycles.get(accidental.id))!;
    expect(fixed.startDate).toBe('2026-12-01');
    expect(fixed.endDate).toBe('2026-12-14');

    // 4. Attempting to set endDate earlier than startDate clamps endDate to startDate so backups remain valid
    await updateCycleConfig(accidental.id, {
      totalBudget: 3000,
      startDate: '2026-12-03',
      endDate: '2026-12-01',
      bufferPercent: 0,
    });
    const clamped = (await db.cycles.get(accidental.id))!;
    expect(clamped.startDate).toBe('2026-12-03');
    expect(clamped.endDate).toBe('2026-12-03');

    // Ensure exported backup validates cleanly
    const backup = await exportBackupJSON();
    await factoryResetAllData();
    await importBackupJSON(backup);
    const reimported = (await db.cycles
      .where('status')
      .equals('active')
      .first())!;
    expect(reimported.startDate).toBe('2026-12-03');
    expect(reimported.endDate).toBe('2026-12-03');
  });

  it('attributes compound transfer + spend discrepancies in any order with zero live-balance drift', async () => {
    const cycle = await seedActiveCycle(); // onHand: 500, bank: 5000, budget: 3000
    // Real scenario: forgot 500 Bank->Cash transfer, 500 Bank QR spend, and 200 Cash spend -> Cash=800 (+300), Bank=4000 (-1000)
    const groupId = await syncActualBalances(cycle, 800, 4000, true);
    expect(groupId).toBeTruthy();

    // Enter Cash spend FIRST (even before entering the transfer that funded it!)
    const step1 = await attributeSyncDiscrepancy(cycle, groupId!, {
      type: 'spend',
      amount: 200,
      account: 'on_hand',
      affectsBudget: true,
      tag: 'Coffee',
      effectiveDate: '2026-12-05',
    });
    let txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    let bal = computeBalances(cycle, txs);
    expect(bal.onHand).toBe(800);
    expect(bal.bank).toBe(4000);
    expect(bal.remainingBudget).toBe(2300); // -700 total

    // Enter Bank -> Cash transfer SECOND
    await attributeSyncDiscrepancy(cycle, groupId!, {
      type: 'transfer',
      amount: 500,
      account: 'bank',
      toAccount: 'on_hand',
      affectsBudget: false,
      effectiveDate: '2026-12-05',
    });
    txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    bal = computeBalances(cycle, txs);
    expect(bal.onHand).toBe(800);
    expect(bal.bank).toBe(4000);
    expect(bal.remainingBudget).toBe(2300);
    const midGroups = deriveSyncDiscrepancyGroups(txs);
    expect(midGroups).toHaveLength(1);
    expect(midGroups[0].cashDiff).toBe(0);
    expect(midGroups[0].bankDiff).toBe(-500);

    // Enter Bank spend THIRD -> discrepancy reaches 0 and sync_adjustment rows auto-clean
    await attributeSyncDiscrepancy(cycle, groupId!, {
      type: 'spend',
      amount: 500,
      account: 'bank',
      affectsBudget: true,
      tag: 'Food',
      effectiveDate: '2026-12-05',
    });
    txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    bal = computeBalances(cycle, txs);
    expect(bal.onHand).toBe(800);
    expect(bal.bank).toBe(4000);
    expect(bal.remainingBudget).toBe(2300);
    expect(deriveSyncDiscrepancyGroups(txs)).toHaveLength(0);

    // Normal spending coexists cleanly after attribution
    await addTransaction(cycle, {
      type: 'spend',
      amount: 100,
      account: 'on_hand',
      affectsBudget: true,
      effectiveDate: '2026-12-05',
    });
    txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    bal = computeBalances(cycle, txs);
    expect(bal.onHand).toBe(700);
    expect(bal.remainingBudget).toBe(2200);

    // Reversible delete + undo on an attributed transaction folds back into syncGroupId without changing live balances
    const deletedCoffee = await deleteTransaction(cycle, step1.txId);
    txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    bal = computeBalances(cycle, txs);
    expect(bal.onHand).toBe(700); // still 700!
    expect(bal.bank).toBe(4000);
    const reopened = deriveSyncDiscrepancyGroups(txs);
    expect(reopened).toHaveLength(1);
    expect(reopened[0].cashDiff).toBe(-200);
    expect(reopened[0].resolved).toBe(false);

    // Undo delete via restoreTransaction re-closes the sync group with zero live balance drift
    await restoreTransaction(cycle, deletedCoffee!);
    txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    bal = computeBalances(cycle, txs);
    expect(bal.onHand).toBe(700);
    expect(deriveSyncDiscrepancyGroups(txs)).toHaveLength(0);
  });

  it('handles non-budget external income attribution, resolveSyncDiscrepancy, deleteSyncGroup, and backup round-trips', async () => {
    const cycle = await seedActiveCycle(); // onHand: 500, bank: 5000, budget: 3000
    const groupId = (await syncActualBalances(cycle, 800, 4000, true))!;

    // Attributing +300 Cash as external non-budget income reveals the full -1000 Bank drop was budget spend
    const incAttr = await attributeSyncDiscrepancy(cycle, groupId, {
      type: 'income',
      amount: 300,
      account: 'on_hand',
      affectsBudget: false,
      note: 'Loan repayment',
      effectiveDate: '2026-12-05',
    });
    let txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    expect(computeBalances(cycle, txs).remainingBudget).toBe(2000); // 3000 - 1000

    // Undo attribution restores -700 net deduction
    await incAttr.undo();
    txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    expect(computeBalances(cycle, txs).remainingBudget).toBe(2300);

    // Dismissing remainder marks group resolved, and undo unresolves it
    const undoResolve = await resolveSyncDiscrepancy(cycle, groupId, true);
    txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    expect(deriveSyncDiscrepancyGroups(txs)[0].resolved).toBe(true);

    // Backup round-trip preserves syncGroupId and syncResolved
    const json = await exportBackupJSON();
    await factoryResetAllData();
    await importBackupJSON(json);
    txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    expect(deriveSyncDiscrepancyGroups(txs)[0].resolved).toBe(true);

    // Re-resolve undo / deleteSyncGroup cleanup
    await undoResolve();
    await deleteSyncGroup(cycle, groupId);
    txs = await db.transactions.where('cycleId').equals(cycle.id).toArray();
    expect(deriveSyncDiscrepancyGroups(txs)).toHaveLength(0);
  });

  it('clears removed optional fields on update, deduplicates tags, and rejects orphaned or self-transfer backups', async () => {
    const cycle = await seedActiveCycle();

    const transferId = await addTransaction(cycle, {
      type: 'transfer',
      amount: 300,
      account: 'bank',
      toAccount: 'on_hand',
      affectsBudget: false,
      note: 'ATM cash',
      effectiveDate: '2026-12-05',
    });

    // Switch transfer -> spend and clear note/tag; old toAccount & note must be removed cleanly
    await updateTransaction(cycle, transferId, {
      type: 'spend',
      amount: 150,
      account: 'bank',
      affectsBudget: true,
      effectiveDate: '2026-12-05',
    });
    const updated = await db.transactions.get(transferId);
    expect(updated?.toAccount).toBeUndefined();
    expect(updated?.note).toBeUndefined();
    expect(updated?.tag).toBeUndefined();
    expect(updated?.tags).toBeUndefined();
    expect('toAccount' in (updated ?? {})).toBe(false);
    expect('note' in (updated ?? {})).toBe(false);
    expect('tags' in (updated ?? {})).toBe(false);

    // Deduplicate tags case-insensitively while preserving first spelling
    await saveSettings(['Food', '  food  ', 'BTS', 'bts', ''], 'on_hand');
    expect((await db.settings.get('default'))?.tags).toEqual(['Food', 'BTS']);

    // Orphaned cycleId rejected
    await expect(
      importBackupJSON(
        JSON.stringify({
          version: 3,
          cycles: [cycle],
          transactions: [
            {
              id: 'orphan-tx',
              cycleId: 'missing-cycle',
              type: 'spend',
              amount: 50,
              account: 'on_hand',
              affectsBudget: true,
              effectiveDate: '2026-12-05',
              createdAt: 1000,
            },
          ],
        })
      )
    ).rejects.toThrow(/unknown cycle/i);

    // Self-transfer rejected
    await expect(
      importBackupJSON(
        JSON.stringify({
          version: 3,
          cycles: [cycle],
          transactions: [
            {
              id: 'self-tx',
              cycleId: cycle.id,
              type: 'transfer',
              amount: 50,
              account: 'bank',
              toAccount: 'bank',
              affectsBudget: false,
              effectiveDate: '2026-12-05',
              createdAt: 1000,
            },
          ],
        })
      )
    ).rejects.toThrow(/destination account/i);
  });

  it('supports multi-tag transactions, updates, attribution, v4 backups, and legacy tag migration', async () => {
    const cycle = await seedActiveCycle();

    // 1. Add multi-tag entry with duplicate/whitespace tags
    const multiId = await addTransaction(cycle, {
      type: 'spend',
      amount: 120,
      account: 'on_hand',
      affectsBudget: true,
      tags: [' Food ', 'Coffee', 'food', ''],
      note: 'Brunch',
      effectiveDate: '2026-12-05',
    });
    const savedMulti = await db.transactions.get(multiId);
    expect(savedMulti?.tags).toEqual(['Food', 'Coffee']);
    expect('tag' in (savedMulti ?? {})).toBe(false);

    // 2. Legacy single tag caller input normalizes to tags array
    const legacyId = await addTransaction(cycle, {
      type: 'spend',
      amount: 45,
      account: 'bank',
      affectsBudget: true,
      tag: 'Transit',
      effectiveDate: '2026-12-05',
    });
    const savedLegacy = await db.transactions.get(legacyId);
    expect(savedLegacy?.tags).toEqual(['Transit']);
    expect('tag' in (savedLegacy ?? {})).toBe(false);

    // 3. Update adds/removes tags, then clears them, then transfer removes tags
    await updateTransaction(cycle, multiId, {
      type: 'spend',
      amount: 120,
      account: 'on_hand',
      affectsBudget: true,
      tags: ['Coffee', 'Misc'],
      note: 'Brunch',
      effectiveDate: '2026-12-05',
    });
    expect((await db.transactions.get(multiId))?.tags).toEqual(['Coffee', 'Misc']);

    await updateTransaction(cycle, multiId, {
      type: 'spend',
      amount: 120,
      account: 'on_hand',
      affectsBudget: true,
      tags: [],
      effectiveDate: '2026-12-05',
    });
    const cleared = await db.transactions.get(multiId);
    expect(cleared?.tags).toBeUndefined();
    expect('tags' in (cleared ?? {})).toBe(false);

    await updateTransaction(cycle, legacyId, {
      type: 'transfer',
      amount: 45,
      account: 'bank',
      toAccount: 'on_hand',
      affectsBudget: false,
      tags: ['ShouldBeDropped'],
      effectiveDate: '2026-12-05',
    });
    expect((await db.transactions.get(legacyId))?.tags).toBeUndefined();

    // 4. Attribute discrepancy preserves multiple tags
    const groupId = (await syncActualBalances(cycle, 300, 4955, true))!;
    const attr = await attributeSyncDiscrepancy(cycle, groupId, {
      type: 'spend',
      amount: 80,
      account: 'on_hand',
      affectsBudget: true,
      tags: ['Food', 'Misc'],
      effectiveDate: '2026-12-05',
    });
    expect((await db.transactions.get(attr.txId))?.tags).toEqual(['Food', 'Misc']);

    // 5. v4 backup round-trip preserves tags array
    const backupV4 = await exportBackupJSON();
    expect(JSON.parse(backupV4).version).toBe(4);
    await factoryResetAllData();
    await importBackupJSON(backupV4);
    expect((await db.transactions.get(attr.txId))?.tags).toEqual(['Food', 'Misc']);

    // 6. Legacy v3 backup with single tag migrates to tags array
    await importBackupJSON(
      JSON.stringify({
        version: 3,
        cycles: [cycle],
        transactions: [
          {
            id: 'legacy-v3-tx',
            cycleId: cycle.id,
            type: 'spend',
            amount: 99,
            account: 'on_hand',
            affectsBudget: true,
            tag: 'Food',
            effectiveDate: '2026-12-05',
            createdAt: 1000,
          },
        ],
      })
    );
    const migrated = await db.transactions.get('legacy-v3-tx');
    expect(migrated?.tags).toEqual(['Food']);
    expect('tag' in (migrated ?? {})).toBe(false);

    // 7. Rejects invalid non-array tags in backup
    await expect(
      importBackupJSON(
        JSON.stringify({
          version: 4,
          cycles: [cycle],
          transactions: [
            {
              id: 'bad-tags-tx',
              cycleId: cycle.id,
              type: 'spend',
              amount: 99,
              account: 'on_hand',
              affectsBudget: true,
              tags: 'Food',
              effectiveDate: '2026-12-05',
              createdAt: 1000,
            },
          ],
        })
      )
    ).rejects.toThrow(/Invalid transaction tags/i);
  });
});
