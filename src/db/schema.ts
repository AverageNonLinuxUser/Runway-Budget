import Dexie, { type EntityTable } from 'dexie';

export type Account = 'on_hand' | 'bank';
export type TxType = 'spend' | 'transfer' | 'income' | 'sync_adjustment';

export interface BudgetCycle {
  id: string;
  startDate: string;       // YYYY-MM-DD (local)
  endDate: string;         // YYYY-MM-DD (inclusive)
  totalBudget: number;     // Independent spending cap for this cycle
  initialOnHand: number;   // Starting wallet cash
  initialBank: number;     // Starting bank balance
  bufferPercent: number;   // Optional safety reserve (0 to 20)
  status: 'active' | 'closed';
}

export interface Transaction {
  id: string;
  cycleId: string;
  type: TxType;
  amount: number;
  account: Account;
  toAccount?: Account;
  affectsBudget?: boolean; // Defaults to true for 'spend' (false optional for pre-cycle spends); optional for 'income' & 'sync_adjustment'
  tag?: string;            // Legacy single-tag field migrated to tags
  tags?: string[];         // Canonical multi-tag list (omitted when empty or on transfer)
  note?: string;
  effectiveDate: string;   // YYYY-MM-DD
  createdAt: number;
  syncGroupId?: string;               // Shared UUID pairing Cash & Bank sync_adjustment rows from one sync
  syncResolved?: boolean;             // True when remaining unattributed discrepancy is marked resolved
  attributedFromSyncGroupId?: string; // Links an attributed spend/transfer/income back to its syncGroupId
}

export interface SyncDiscrepancyGroup {
  syncGroupId: string;
  cycleId: string;
  effectiveDate: string;
  createdAt: number;
  cashDiff: number;
  bankDiff: number;
  netDiff: number;
  netBudgetDeduction: number;
  deductMissingFromBudget: boolean;
  resolved: boolean;
}

export interface DailySnapshot {
  date: string;            // Primary key: YYYY-MM-DD
  cycleId: string;
  startOfDayTotal: number;
  lockedAllowance: number;
}

export interface AppSettings {
  id: 'default';
  tags: string[];
  defaultAccount: Account;
}

class RunwayDB extends Dexie {
  cycles!: EntityTable<BudgetCycle, 'id'>;
  transactions!: EntityTable<Transaction, 'id'>;
  dailySnapshots!: EntityTable<DailySnapshot, 'date'>;
  settings!: EntityTable<AppSettings, 'id'>;

  constructor() {
    super('RunwayBudgetDB');
    this.version(2).stores({
      cycles: 'id, status',
      transactions: 'id, cycleId, effectiveDate, createdAt',
      dailySnapshots: 'date, cycleId',
      settings: 'id',
    });
    this.version(3).stores({
      cycles: 'id, status',
      transactions:
        'id, cycleId, effectiveDate, createdAt, syncGroupId, attributedFromSyncGroupId',
      dailySnapshots: 'date, cycleId',
      settings: 'id',
    });
    this.version(4)
      .stores({
        cycles: 'id, status',
        transactions:
          'id, cycleId, effectiveDate, createdAt, syncGroupId, attributedFromSyncGroupId',
        dailySnapshots: 'date, cycleId',
        settings: 'id',
      })
      .upgrade(async (tx) => {
        await tx
          .table('transactions')
          .toCollection()
          .modify((row: Transaction) => {
            if (row.type === 'transfer') {
              delete row.tags;
              delete row.tag;
              return;
            }
            const seen = new Set<string>();
            const merged: string[] = [];
            const candidates: unknown[] = [];
            if (Array.isArray(row.tags)) candidates.push(...row.tags);
            if (typeof row.tag === 'string') candidates.push(row.tag);
            for (const item of candidates) {
              if (typeof item !== 'string') continue;
              const cleaned = item.replace(/\s+/g, ' ').trim();
              if (!cleaned) continue;
              const key = cleaned.toLowerCase();
              if (seen.has(key)) continue;
              seen.add(key);
              merged.push(cleaned);
            }
            if (merged.length > 0) {
              row.tags = merged;
            } else {
              delete row.tags;
            }
            delete row.tag;
          });
      });
  }
}

export const db = new RunwayDB();

export const DEFAULT_TAGS = ['Food', 'Transit', 'Coffee', 'Misc'];

export async function requestPersistence(): Promise<boolean> {
  try {
    if (navigator.storage && navigator.storage.persist) {
      return await navigator.storage.persist();
    }
  } catch {
    // Ignore storage persistence errors in restricted / private browsing contexts
  }
  return false;
}
