import { describe, expect, it } from 'vitest';
import { type BudgetCycle, type Transaction } from '../db/schema';
import {
  calculateMorningLock,
  computeBalances,
  computeSyncBudgetDeduction,
  daysBetweenInclusive,
  deriveSyncDiscrepancyGroups,
  getLocalDateString,
  getTransactionAccountDeltas,
  getTransactionTags,
  isValidIsoDate,
  normalizeTagList,
  offsetIsoDate,
  roundCurrency,
} from './allowance';

function makeCycle(overrides: Partial<BudgetCycle> = {}): BudgetCycle {
  return {
    id: 'cycle-1',
    startDate: '2026-12-01',
    endDate: '2026-12-10',
    totalBudget: 3000,
    initialOnHand: 1000,
    initialBank: 5000,
    bufferPercent: 0,
    status: 'active',
    ...overrides,
  };
}

function makeTx(overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: 'tx-1',
    cycleId: 'cycle-1',
    type: 'spend',
    amount: 100,
    account: 'on_hand',
    affectsBudget: true,
    effectiveDate: '2026-12-01',
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('allowance logic', () => {
  describe('roundCurrency', () => {
    it('rounds to two decimal places without IEEE-754 drift', () => {
      expect(roundCurrency(0.1 + 0.2)).toBe(0.3);
      expect(roundCurrency(10.005)).toBe(10.01);
      expect(roundCurrency(123.456)).toBe(123.46);
      expect(roundCurrency(0)).toBe(0);
    });
  });

  describe('isValidIsoDate', () => {
    it('accepts valid YYYY-MM-DD calendar dates including leap years', () => {
      expect(isValidIsoDate('2026-12-12')).toBe(true);
      expect(isValidIsoDate('2024-02-29')).toBe(true);
    });

    it('rejects malformed strings, non-strings, and impossible calendar dates', () => {
      expect(isValidIsoDate('2026-02-29')).toBe(false);
      expect(isValidIsoDate('2026-04-31')).toBe(false);
      expect(isValidIsoDate('2026-13-01')).toBe(false);
      expect(isValidIsoDate('2026/12/12')).toBe(false);
      expect(isValidIsoDate('2026-2-5')).toBe(false);
      expect(isValidIsoDate(null)).toBe(false);
      expect(isValidIsoDate(12345)).toBe(false);
    });
  });

  describe('getLocalDateString & offsetIsoDate', () => {
    it('formats local dates and applies positive and negative day offsets across year boundaries', () => {
      const jan1 = new Date(2026, 0, 1, 12, 0, 0);
      expect(getLocalDateString(0, jan1)).toBe('2026-01-01');
      expect(getLocalDateString(-1, jan1)).toBe('2025-12-31');
      expect(getLocalDateString(14, jan1)).toBe('2026-01-15');

      expect(offsetIsoDate('2026-03-01', -1)).toBe('2026-02-28');
      expect(offsetIsoDate('2024-03-01', -1)).toBe('2024-02-29');
      expect(offsetIsoDate('2026-12-31', 1)).toBe('2027-01-01');
      expect(offsetIsoDate('not-a-date', 0)).toBe(getLocalDateString(0));
    });
  });

  describe('daysBetweenInclusive', () => {
    it('counts inclusive calendar days and clamps past deadlines or invalid dates to 1', () => {
      expect(daysBetweenInclusive('2026-12-01', '2026-12-01')).toBe(1);
      expect(daysBetweenInclusive('2026-12-01', '2026-12-10')).toBe(10);
      expect(daysBetweenInclusive('2026-12-15', '2026-12-10')).toBe(1);
      expect(daysBetweenInclusive('invalid', '2026-12-10')).toBe(1);
    });

    it('is immune to 23-hour and 25-hour DST transitions', () => {
      expect(daysBetweenInclusive('2026-03-07', '2026-03-09')).toBe(3);
      expect(daysBetweenInclusive('2026-10-31', '2026-11-02')).toBe(3);
    });
  });

  describe('computeBalances', () => {
    it('computes initial balances and independent spending budget cap', () => {
      const cycle = makeCycle();
      const res = computeBalances(cycle, []);
      expect(res).toEqual({
        onHand: 1000,
        bank: 5000,
        total: 6000,
        remainingBudget: 3000,
        effectiveBudgetCap: 3000,
        bufferReserve: 0,
        spendableTotal: 3000,
      });
    });

    it('avoids floating-point drift using satang integer math', () => {
      const cycle = makeCycle({
        totalBudget: 1,
        initialOnHand: 1,
        initialBank: 0,
      });
      const txs = [
        makeTx({ id: '1', amount: 0.1 }),
        makeTx({ id: '2', amount: 0.2 }),
        makeTx({ id: '3', amount: 0.3 }),
      ];
      const res = computeBalances(cycle, txs);
      expect(res.onHand).toBe(0.4);
      expect(res.remainingBudget).toBe(0.4);
      expect(res.spendableTotal).toBe(0.4);
    });

    it('handles transfers between accounts without affecting budget or total assets', () => {
      const cycle = makeCycle();
      const txs = [
        makeTx({
          type: 'transfer',
          account: 'bank',
          toAccount: 'on_hand',
          amount: 500,
          affectsBudget: false,
        }),
      ];
      const res = computeBalances(cycle, txs);
      expect(res.onHand).toBe(1500);
      expect(res.bank).toBe(4500);
      expect(res.total).toBe(6000);
      expect(res.remainingBudget).toBe(3000);
    });

    it('distinguishes income that affects budget from asset-only income', () => {
      const cycle = makeCycle({
        totalBudget: 2000,
        initialOnHand: 500,
        initialBank: 0,
        bufferPercent: 10,
      });

      // Asset-constrained initially: bufferedBudget is 1800, but totalAssets is 500
      expect(computeBalances(cycle, []).spendableTotal).toBe(500);

      // Asset-only income lifts asset guardrail without raising budget cap
      const assetOnly = computeBalances(cycle, [
        makeTx({
          id: 'inc-1',
          type: 'income',
          account: 'bank',
          amount: 2000,
          affectsBudget: false,
        }),
      ]);
      expect(assetOnly.total).toBe(2500);
      expect(assetOnly.effectiveBudgetCap).toBe(2000);
      expect(assetOnly.bufferReserve).toBe(200);
      expect(assetOnly.spendableTotal).toBe(1800);

      // Budget-affecting income raises effectiveBudgetCap and recalculates buffer
      const budgetLift = computeBalances(cycle, [
        makeTx({
          id: 'inc-2',
          type: 'income',
          account: 'bank',
          amount: 1000,
          affectsBudget: true,
        }),
      ]);
      expect(budgetLift.effectiveBudgetCap).toBe(3000);
      expect(budgetLift.bufferReserve).toBe(300);
      expect(budgetLift.remainingBudget).toBe(3000);
      expect(budgetLift.spendableTotal).toBe(1500); // capped by 500 + 1000 total assets
    });

    it('applies negative sync adjustments to budget only when affectsBudget is true', () => {
      const cycle = makeCycle();
      const budgetDeducted = computeBalances(cycle, [
        makeTx({
          type: 'sync_adjustment',
          account: 'on_hand',
          amount: -200,
          affectsBudget: true,
        }),
      ]);
      expect(budgetDeducted.onHand).toBe(800);
      expect(budgetDeducted.remainingBudget).toBe(2800);

      const nonBudgetSync = computeBalances(cycle, [
        makeTx({
          type: 'sync_adjustment',
          account: 'on_hand',
          amount: -200,
          affectsBudget: false,
        }),
      ]);
      expect(nonBudgetSync.onHand).toBe(800);
      expect(nonBudgetSync.remainingBudget).toBe(3000);

      // Positive ungrouped legacy sync_adjustment must never inflate spending budget
      const positiveUngroupedSync = computeBalances(cycle, [
        makeTx({
          type: 'sync_adjustment',
          account: 'on_hand',
          amount: 500,
          affectsBudget: true,
        }),
      ]);
      expect(positiveUngroupedSync.onHand).toBe(1500);
      expect(positiveUngroupedSync.remainingBudget).toBe(3000);
      expect(
        computeSyncBudgetDeduction([
          makeTx({
            type: 'sync_adjustment',
            account: 'on_hand',
            amount: 500,
            affectsBudget: true,
          }),
        ])
      ).toBe(0);
    });

    it('allows pre-cycle spend with affectsBudget=false to deduct account balance without shrinking cycle budget', () => {
      const cycle = makeCycle({
        startDate: '2026-12-05',
        endDate: '2026-12-14',
        totalBudget: 3000,
        initialOnHand: 1000,
        initialBank: 5000,
      });

      const balanceOnlySpend = computeBalances(cycle, [
        makeTx({
          type: 'spend',
          account: 'on_hand',
          amount: 250,
          affectsBudget: false,
          effectiveDate: '2026-12-04',
        }),
      ]);
      expect(balanceOnlySpend.onHand).toBe(750);
      expect(balanceOnlySpend.remainingBudget).toBe(3000);
      expect(balanceOnlySpend.spendableTotal).toBe(3000);

      const lock = calculateMorningLock(
        cycle,
        [
          makeTx({
            type: 'spend',
            account: 'on_hand',
            amount: 250,
            affectsBudget: false,
            effectiveDate: '2026-12-04',
          }),
        ],
        '2026-12-05'
      );
      expect(lock.lockedAllowance).toBe(300);
    });

    it('applies Option A net-missing budget rule per syncGroupId without cross-canceling distinct sync events', () => {
      const cycle = makeCycle({
        totalBudget: 3000,
        initialOnHand: 500,
        initialBank: 5000,
      });

      // Group 1: Bank -1000, Cash +300 -> Net -700 deducted from budget
      const group1Txs: Transaction[] = [
        makeTx({
          id: 'g1-bank',
          type: 'sync_adjustment',
          account: 'bank',
          amount: -1000,
          affectsBudget: true,
          syncGroupId: 'group-1',
          effectiveDate: '2026-12-02',
          createdAt: 1000,
        }),
        makeTx({
          id: 'g1-cash',
          type: 'sync_adjustment',
          account: 'on_hand',
          amount: 300,
          affectsBudget: true,
          syncGroupId: 'group-1',
          effectiveDate: '2026-12-02',
          createdAt: 1001,
        }),
      ];
      const res1 = computeBalances(cycle, group1Txs);
      expect(res1.bank).toBe(4000);
      expect(res1.onHand).toBe(800);
      expect(res1.remainingBudget).toBe(2300); // 3000 - 700 net missing
      expect(computeSyncBudgetDeduction(group1Txs)).toBe(700);

      // Group 2 on a different day with a net surplus (+400 cash, -100 bank -> net +300)
      // Must add 0 to budget AND must NOT cancel Group 1's -700 deduction
      const twoGroupTxs: Transaction[] = [
        ...group1Txs,
        makeTx({
          id: 'g2-cash',
          type: 'sync_adjustment',
          account: 'on_hand',
          amount: 400,
          affectsBudget: true,
          syncGroupId: 'group-2',
          syncResolved: true,
          effectiveDate: '2026-12-04',
          createdAt: 2000,
        }),
        makeTx({
          id: 'g2-bank',
          type: 'sync_adjustment',
          account: 'bank',
          amount: -100,
          affectsBudget: true,
          syncGroupId: 'group-2',
          syncResolved: true,
          effectiveDate: '2026-12-04',
          createdAt: 2001,
        }),
      ];
      const res2 = computeBalances(cycle, twoGroupTxs);
      expect(res2.remainingBudget).toBe(2300);
      expect(computeSyncBudgetDeduction(twoGroupTxs)).toBe(700);

      const groups = deriveSyncDiscrepancyGroups(twoGroupTxs);
      expect(groups).toHaveLength(2);
      expect(groups[0].syncGroupId).toBe('group-2');
      expect(groups[0].resolved).toBe(true);
      expect(groups[0].netBudgetDeduction).toBe(0);
      expect(groups[1].syncGroupId).toBe('group-1');
      expect(groups[1].resolved).toBe(false);
      expect(groups[1].netBudgetDeduction).toBe(700);

      expect(
        getTransactionAccountDeltas({
          type: 'transfer',
          account: 'bank',
          toAccount: 'on_hand',
          amount: 500,
        })
      ).toEqual({ cashDelta: 500, bankDelta: -500 });
    });
  });

  describe('normalizeTagList & getTransactionTags', () => {
    it('normalizes arrays and legacy single tag with case-insensitive deduplication', () => {
      expect(normalizeTagList([' Food ', 'coffee', 'FOOD', '', '  Milk  Tea '])).toEqual([
        'Food',
        'coffee',
        'Milk Tea',
      ]);
      expect(normalizeTagList('  Transit ')).toEqual(['Transit']);
      expect(normalizeTagList(undefined)).toEqual([]);
      expect(normalizeTagList([null, 42, '   '])).toEqual([]);

      expect(getTransactionTags({ tags: ['Food', 'Coffee'] })).toEqual([
        'Food',
        'Coffee',
      ]);
      expect(getTransactionTags({ tag: 'Food' })).toEqual(['Food']);
      expect(
        getTransactionTags({ tags: ['Food', 'Transit'], tag: 'food' })
      ).toEqual(['Food', 'Transit']);
      expect(getTransactionTags({ tags: ['Coffee'], tag: 'Food' })).toEqual([
        'Coffee',
        'Food',
      ]);
      expect(getTransactionTags({})).toEqual([]);
    });
  });

  describe('calculateMorningLock', () => {
    it('locks morning allowance ignoring same-day spending while including same-day income', () => {
      const cycle = makeCycle({
        startDate: '2026-12-01',
        endDate: '2026-12-10',
        totalBudget: 3000,
      });
      const txs: Transaction[] = [
        // Prior day spend: reduces start-of-day spendable from 3000 to 2700
        makeTx({
          id: 'prior-spend',
          type: 'spend',
          amount: 300,
          effectiveDate: '2026-12-01',
        }),
        // Same-day spend: must NOT shrink today's locked morning limit
        makeTx({
          id: 'today-spend',
          type: 'spend',
          amount: 500,
          effectiveDate: '2026-12-02',
        }),
      ];

      // On Dec 2 -> 9 days inclusive remaining (Dec 2..Dec 10): 2700 / 9 = 300
      const lock = calculateMorningLock(cycle, txs, '2026-12-02');
      expect(lock.remainingDays).toBe(9);
      expect(lock.startOfDayTotal).toBe(2700);
      expect(lock.lockedAllowance).toBe(300);

      // Adding same-day budget income immediately increases today's morning lock
      const withIncome = calculateMorningLock(
        cycle,
        [
          ...txs,
          makeTx({
            id: 'today-inc',
            type: 'income',
            account: 'bank',
            amount: 900,
            affectsBudget: true,
            effectiveDate: '2026-12-02',
          }),
        ],
        '2026-12-02'
      );
      expect(withIncome.startOfDayTotal).toBe(3600);
      expect(withIncome.lockedAllowance).toBe(400);

      // Same-day balance sync adjustment (e.g., on Day 1 of a cycle) updates today's morning lock
      const withSameDaySync = calculateMorningLock(
        cycle,
        [
          ...txs,
          makeTx({
            id: 'today-sync',
            type: 'sync_adjustment',
            account: 'on_hand',
            amount: -900,
            affectsBudget: true,
            effectiveDate: '2026-12-02',
          }),
        ],
        '2026-12-02'
      );
      expect(withSameDaySync.startOfDayTotal).toBe(1800);
      expect(withSameDaySync.lockedAllowance).toBe(200);
    });
  });
});
