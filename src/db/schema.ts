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
  tag?: string;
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
