import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../db/schema';
import {
  addTransactions,
  deleteTransactions,
  exportBackupJSON,
  factoryResetAllData,
  startNewCycle,
} from '../db/repository';
import { computeBalances } from './allowance';
import {
  isValidMistralModel,
  MAX_RECEIPT_AMOUNT,
  normalizeScannedEntries,
  runReceiptScanQueue,
  setMistralApiKey,
  setMistralModel,
  validateBatchBalances,
  type CompressedReceiptPhoto,
  type PhotoScanStatus,
} from './receiptScan';

function makePhoto(id: string): CompressedReceiptPhoto {
  return {
    id,
    name: `${id}.jpg`,
    dataUrl: 'data:image/jpeg;base64,AAAA',
    sizeBytes: 3,
    width: 100,
    height: 100,
  };
}

describe('receiptScan logic', () => {
  beforeEach(async () => {
    await factoryResetAllData();
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });
  });

  it('validates Mistral model IDs with strict allowlist', () => {
    expect(isValidMistralModel('mistral-5-flash')).toBe(true);
    expect(isValidMistralModel('mistral-5-nano')).toBe(true);
    expect(isValidMistralModel('mistral-small-2603')).toBe(true);
    expect(isValidMistralModel('mistral-large-4-0')).toBe(true);
    expect(isValidMistralModel('pixtral-12b-2409')).toBe(true);
    expect(isValidMistralModel('ft:model_v1.0:abc')).toBe(true);
    expect(isValidMistralModel('')).toBe(false);
    expect(isValidMistralModel('../hack')).toBe(false);
    expect(isValidMistralModel('model with space')).toBe(false);
    expect(isValidMistralModel('a'.repeat(65))).toBe(false);
  });

  it('converts Thai Buddhist Era dates and strips currency symbols from string amounts', () => {
    const entries = normalizeScannedEntries(
      [
        {
          amount: '฿1,250.50',
          note: 'Lotus',
          date: '2569-12-20',
          tags: ['Food', 'Misc'],
          currency: 'THB',
        },
        {
          amount: 'THB 89.00',
          note: 'Cafe',
          date: '2569-12-26',
          tag: 'coffee',
        },
      ],
      {
        sourcePhotoId: 'p-be',
        tags: ['Food', 'Coffee', 'Misc'],
        today: '2026-12-26',
        cycleStartDate: '2026-12-01',
        defaultAccount: 'on_hand',
      }
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      amount: '1250.5',
      effectiveDate: '2026-12-20',
      tags: ['Food', 'Misc'],
    });
    expect(entries[1]).toMatchObject({
      amount: '89',
      effectiveDate: '2026-12-26',
      tags: ['Coffee'],
    });
  });

  it('normalizes valid entries and rejects hallucinated amounts or invalid dates', () => {
    const entries = normalizeScannedEntries(
      [
        {
          amount: 120.456,
          note: '  7-Eleven   Bento  ',
          date: '2026-12-20',
          tags: ['food', 'COFFEE', 'Food', 'Unknown'],
          currency: 'thb',
        },
        {
          amount: '1,500.50',
          note: 'x'.repeat(100),
          date: '2026-02-30', // impossible calendar date
          tags: ['Unknown'],
          currency: 'usd',
        },
        {
          amount: 80,
          note: 'Pre-cycle coffee',
          date: '2026-11-28',
          tag: 'COFFEE',
        },
        {
          amount: 50,
          note: 'Future date hallucination',
          date: '2027-01-15',
        },
        { amount: 0, note: 'Zero' },
        { amount: -25, note: 'Negative' },
        { amount: Number.NaN, note: 'NaN' },
        { amount: MAX_RECEIPT_AMOUNT + 1, note: 'Way too huge' },
        null,
      ],
      {
        sourcePhotoId: 'p1',
        tags: ['Food', 'Coffee', 'Transit'],
        today: '2026-12-25',
        cycleStartDate: '2026-12-01',
        defaultAccount: 'on_hand',
      }
    );

    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({
      sourcePhotoId: 'p1',
      included: true,
      amount: '120.46',
      note: '7-Eleven Bento',
      effectiveDate: '2026-12-20',
      tags: ['Food', 'Coffee'],
      currency: 'THB',
      account: 'on_hand',
      affectsBudget: true,
    });
    expect(entries[1]).toMatchObject({
      amount: '1500.5',
      note: 'x'.repeat(80),
      effectiveDate: '2026-12-25',
      tags: [],
      currency: 'USD',
      affectsBudget: true,
    });
    expect(entries[2]).toMatchObject({
      amount: '80',
      effectiveDate: '2026-11-28',
      tags: ['Coffee'],
      affectsBudget: false, // pre-cycle default
    });
    expect(entries[3]).toMatchObject({
      amount: '50',
      effectiveDate: '2026-12-25', // future date clamped to today
    });
  });

  it('validates cumulative batch balances and ignores rejected drafts', () => {
    const cycle = {
      id: 'c1',
      startDate: '2026-12-01',
      endDate: '2026-12-31',
      totalBudget: 3000,
      initialOnHand: 500,
      initialBank: 2000,
      bufferPercent: 0,
      status: 'active' as const,
    };

    const result = validateBatchBalances(cycle, [], [
      {
        id: 'd1',
        sourcePhotoId: 'p1',
        included: true,
        amount: '300',
        note: 'Lunch',
        effectiveDate: '2026-12-25',
        tags: ['Food'],
        account: 'on_hand',
        affectsBudget: true,
        currency: 'THB',
      },
      {
        id: 'd2',
        sourcePhotoId: 'p2',
        included: true,
        amount: '250',
        note: 'Dinner',
        effectiveDate: '2026-12-25',
        tags: ['Food'],
        account: 'on_hand',
        affectsBudget: true,
        currency: 'THB',
      },
      {
        id: 'd3',
        sourcePhotoId: 'p3',
        included: false,
        amount: '9999',
        note: 'Rejected',
        effectiveDate: '2026-12-25',
        tags: [],
        account: 'bank',
        affectsBudget: true,
        currency: 'THB',
      },
    ]);

    expect(result.ok).toBe(false);
    expect(result.onHandNeeded).toBe(550);
    expect(result.onHandAvailable).toBe(500);
    expect(result.overdraftAccounts.has('on_hand')).toBe(true);
    expect(result.overdraftAccounts.has('bank')).toBe(false);
  });

  it('limits scan concurrency and isolates partial failures', async () => {
    let active = 0;
    let peak = 0;
    const updates: Array<{ id: string; state: PhotoScanStatus['state'] }> = [];

    const mockFetch: typeof fetch = async (_input, init) => {
      active += 1;
      peak = Math.max(peak, active);
      const parsed = JSON.parse(String(init?.body)) as { image: string };
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;

      if (parsed.image.includes('BBBB')) {
        return new Response(
          JSON.stringify({ error: 'Upstream boom', code: 'UPSTREAM_ERROR' }),
          { status: 502, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          entries: [{ amount: 75, note: 'Coffee', date: '2026-12-25', tag: 'Coffee', currency: 'THB' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const photos: CompressedReceiptPhoto[] = [
      makePhoto('p1'),
      { ...makePhoto('p2'), dataUrl: 'data:image/jpeg;base64,BBBB' },
      makePhoto('p3'),
      makePhoto('p4'),
    ];

    const controller = new AbortController();
    const results = await runReceiptScanQueue(photos, {
      apiKey: 'test-key-123456',
      model: 'mistral-5-flash',
      tags: ['Coffee'],
      today: '2026-12-25',
      cycleStartDate: '2026-12-01',
      defaultAccount: 'on_hand',
      concurrency: 2,
      signal: controller.signal,
      fetchFn: mockFetch,
      onItemUpdate: (id, st) => updates.push({ id, state: st.state }),
    });

    expect(peak).toBeLessThanOrEqual(2);
    expect(results.p1.state).toBe('done');
    expect(results.p2.state).toBe('error');
    expect(results.p3.state).toBe('done');
    expect(results.p4.state).toBe('done');
    expect(updates.some((u) => u.id === 'p1' && u.state === 'done')).toBe(true);
  });

  it('commits batch atomically, rolls back on overdraft, and undoes batch cleanly', async () => {
    await startNewCycle(null, {
      totalBudget: 3000,
      startDate: '2026-12-01',
      endDate: '2026-12-31',
      initialOnHand: 500,
      initialBank: 2000,
      bufferPercent: 0,
    });
    const cycle = await db.cycles.where('status').equals('active').first();
    if (!cycle) throw new Error('Expected active cycle');

    // Combined 300 + 250 = 550 > 500 -> whole batch must fail atomically
    await expect(
      addTransactions(cycle, [
        {
          type: 'spend',
          amount: 300,
          account: 'on_hand',
          affectsBudget: true,
          effectiveDate: '2026-12-25',
        },
        {
          type: 'spend',
          amount: 250,
          account: 'on_hand',
          affectsBudget: true,
          effectiveDate: '2026-12-25',
        },
      ])
    ).rejects.toThrow(/Insufficient On-Hand Cash balance/);
    expect(await db.transactions.count()).toBe(0);

    // Valid batch succeeds and updates balance
    const ids = await addTransactions(cycle, [
      {
        type: 'spend',
        amount: 200,
        account: 'on_hand',
        affectsBudget: true,
        effectiveDate: '2026-12-25',
        note: 'Lunch',
      },
      {
        type: 'spend',
        amount: 350,
        account: 'bank',
        affectsBudget: true,
        effectiveDate: '2026-12-25',
        note: 'Groceries',
      },
    ]);
    expect(ids).toHaveLength(2);
    const txsAfter = await db.transactions.toArray();
    expect(computeBalances(cycle, txsAfter)).toMatchObject({
      onHand: 300,
      bank: 1650,
    });

    // Undo deletes entire batch
    await deleteTransactions(cycle, ids);
    expect(await db.transactions.count()).toBe(0);
  });

  it('excludes Mistral API key and model from JSON backups', async () => {
    setMistralApiKey('super-secret-mistral-key-9999');
    setMistralModel('mistral-large-4-0');

    const backup = await exportBackupJSON();
    expect(backup).not.toContain('super-secret-mistral-key-9999');
    expect(backup).not.toContain('mistral-large-4-0');
    expect(backup).not.toContain('runway_mistral');
  });
});
