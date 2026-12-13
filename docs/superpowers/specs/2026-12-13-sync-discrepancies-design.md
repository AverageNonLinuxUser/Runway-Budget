# Balance Sync Discrepancies & Deferred Attribution Design

**Date:** 2026-12-13  
**Status:** Draft for User Review  
**Approach:** Paired Per-Sync Discrepancy Cards (Option A Net-Missing Budget Rule)

---

## 1. Purpose & Success Criteria

When a user syncs their actual Wallet Cash and Bank App balances in Runway Budget, mismatches frequently stem from multiple combined causes—for example, withdrawing cash from an ATM or transferring between accounts *and* making one or more unlogged purchases. At the moment of syncing, the user wants a fast, low-friction check-in without being forced to itemize everything immediately.

### Goals
1. **Fast sync, attribute later:** Entering actual Cash and Bank balances previews the discrepancy immediately and saves a paired discrepancy card in one tap so the user can attribute causes later.
2. **Multi-cause & cross-account transfer support:** A single sync discrepancy can be explained across multiple transactions (`Spend`, `Transfer`, and `Income`) entered in any order.
3. **Zero live-balance drift & coexistence with normal spending:** Synced Cash and Bank balances act as ground truth. Normal `+ Log` transactions adjust live balances as usual, whereas attributing items against a recorded sync discrepancy shifts the unexplained remainder 1-for-1 without altering live Cash or Bank balances.
4. **Accurate Option A budget impact:** While a sync discrepancy has unattributed remainders (e.g., `Bank -฿1,000` and `Cash +฿300`), only the *net* missing total across both accounts (`min(0, cashDiff + bankDiff) = -฿700`) is deducted from the cycle spending budget so unlogged transfers do not over-penalize the daily allowance.

---

## 2. Data Model & Schema (`src/db/schema.ts`)

All discrepancy state stays inside the existing `transactions` table so balance math, morning lock snapshots, stats, and JSON backups remain pure and self-contained.

### `Transaction` Interface Extensions
```ts
export interface Transaction {
  id: string;
  cycleId: string;
  type: TxType;
  amount: number;
  account: Account;
  toAccount?: Account;
  affectsBudget?: boolean;
  tag?: string;
  note?: string;
  effectiveDate: string;              // YYYY-MM-DD
  createdAt: number;
  syncGroupId?: string;               // Shared UUID pairing Cash & Bank sync_adjustment rows from one sync event
  syncResolved?: boolean;             // True when user marks remaining unattributed discrepancy as resolved/dismissed
  attributedFromSyncGroupId?: string; // Links an attributed spend/transfer/income back to its parent syncGroupId
}
```

- **Dexie Schema Version:** Add `this.version(3).stores({ ... })` indexing `syncGroupId` and `attributedFromSyncGroupId` on `transactions` (`id, cycleId, effectiveDate, createdAt, syncGroupId, attributedFromSyncGroupId`). No data migration callback is required because legacy `sync_adjustment` records without `syncGroupId` remain valid and preserve their legacy per-row behavior.
- **Derived `SyncDiscrepancyGroup` View Model:**
  Computed from active-cycle `transactions` where `type === 'sync_adjustment' && typeof syncGroupId === 'string'`:
  - `syncGroupId: string`
  - `cycleId: string`
  - `effectiveDate: string` (the sync event's stamped date, `max(yesterday, cycle.startDate)`)
  - `createdAt: number`
  - `cashDiff: number` (signed Baht on `on_hand`; `0` if no `on_hand` row exists in the group)
  - `bankDiff: number` (signed Baht on `bank`; `0` if no `bank` row exists in the group)
  - `deductMissingFromBudget: boolean` (`true` if any row in the group has `affectsBudget === true`)
  - `resolved: boolean` (`true` if `cashDiff === 0 && bankDiff === 0`, or every remaining row in the group has `syncResolved === true`)

---

## 3. Financial & Balance Invariants (`src/logic/allowance.ts`, `src/components/StatsView.tsx`)

### 3.1 Account Balances (`onHand`, `bank`, `total`)
Every `sync_adjustment` row continues to add its signed integer-satang amount (`toSatang(tx.amount)`) to its target account (`on_hand` or `bank`).

### 3.2 Net-Missing Budget Rule (`computeBalances`)
- **Legacy ungrouped `sync_adjustment` rows (`!tx.syncGroupId`):** Preserve existing behavior (`if (tx.affectsBudget) remainingBudgetSatang += amtSatang`).
- **Grouped `sync_adjustment` rows (`tx.syncGroupId`):**
  1. Accumulate `groupNetSatang` (`cashDiffSatang + bankDiffSatang`) and `groupAffectsBudget` (`Boolean(tx.affectsBudget)`) per `syncGroupId`.
  2. For each group where `groupAffectsBudget` is `true`, add `Math.min(0, groupNetSatang)` to `remainingBudgetSatang`.
  3. A positive net surplus (`groupNetSatang > 0`) adds `0` to `remainingBudgetSatang` and `0` to `effectiveBudgetCapSatang`; budget only increases if the user explicitly attributes a surplus as `income` with `affectsBudget: true`.

### 3.3 Stats Consistency (`StatsView.tsx`)
`StatsView` computes `budgetSyncDeductions` using the identical per-group net rule (`Math.abs(Math.min(0, groupNet))` for budget-affecting sync groups, plus legacy ungrouped negative deductions) so `CockpitView` (`Budget left`) and `StatsView` (`Budget Used` and `Unlogged Sync`) always match to the satang.

### 3.4 Attribution Balance Lock Invariant
For any real transaction `T` attributed to `syncGroupId`:
- Let `(deltaCash, deltaBank)` be `T`'s effect on `(onHand, bank)`:
  - `spend` of `A` on `on_hand`: `(-A, 0)`; on `bank`: `(0, -A)`
  - `income` of `A` on `on_hand`: `(+A, 0)`; on `bank`: `(0, +A)`
  - `transfer` of `A` from `bank` to `on_hand`: `(+A, -A)`; from `on_hand` to `bank`: `(-A, +A)`
- Simultaneously update the sync group's remaining adjustments to:
  - `newCashDiff = roundCurrency(oldCashDiff - deltaCash)`
  - `newBankDiff = roundCurrency(oldBankDiff - deltaBank)`
- **Result:** `(deltaCash + newCashDiff) === oldCashDiff` and `(deltaBank + newBankDiff) === oldBankDiff`. Live `onHand` and `bank` balances never change by even one satang during attribution, and multiple attributions (transfers + spends + income) produce the exact same result regardless of entry order.

---

## 4. Repository Operations & Edge Cases (`src/db/repository.ts`)

All multi-step operations execute inside atomic `db.transaction('rw', db.transactions, db.dailySnapshots, ...)` blocks and refresh today's snapshot whenever morning-lock-relevant records change.

1. **`syncActualBalances(cycle, actualOnHand, actualBank, deductMissingFromBudget)`:**
   - Computes `diffOnHand` and `diffBank` against current balances. If both are `0`, exits without writing records.
   - Generates a shared `syncGroupId = crypto.randomUUID()` and stamps `effectiveDate = max(yesterday, cycle.startDate)`.
   - Inserts `sync_adjustment` row(s) for non-zero account diffs with `syncGroupId`, `syncResolved: false`, and `affectsBudget: deductMissingFromBudget`.
   - Returns `syncGroupId` so the caller can offer an Undo action.

2. **`attributeSyncDiscrepancy(cycle, syncGroupId, data)`:**
   - Validates `data.amount > 0`, valid account(s), and `isValidIsoDate(data.effectiveDate)`.
   - Reads current `sync_adjustment` rows for `syncGroupId` (throws if group does not exist in `cycle.id`).
   - Computes `(newCashDiff, newBankDiff)` via the Attribution Balance Lock Invariant:
     - Updates existing account adjustment row if `newDiff !== 0`, inserts the missing counterpart account row if a transfer/entry introduces a non-zero remainder on the other account (inheriting the group's `effectiveDate`, `createdAt`, `affectsBudget`, and `syncResolved: false`), and deletes any adjustment row whose `newDiff === 0`.
   - Inserts the new `spend`, `transfer`, or `income` record with `attributedFromSyncGroupId: syncGroupId`.
   - Refreshes today's snapshot and returns an undo restoration snapshot (`previousSyncRows` + `createdTxId`) so clicking **Undo** atomically restores the exact prior sync rows and deletes the attributed transaction.

3. **`resolveSyncDiscrepancy(cycle, syncGroupId, resolved = true)`:**
   - Updates `syncResolved` on all remaining `sync_adjustment` rows in `syncGroupId` (allowing users to dismiss small leftover change from the Cockpit banner while retaining its balance/budget adjustment in the ledger, or reopen it later).

4. **Editing or Deleting Previously Attributed Transactions (`updateTransaction`, `deleteTransaction`, `restoreTransaction`):**
   - **Deleting an attributed transaction (`tx.attributedFromSyncGroupId`):** Atomically folds `tx`'s `(deltaCash, deltaBank)` back into `tx.attributedFromSyncGroupId` (`cashDiff += deltaCash`, `bankDiff += deltaBank`, setting `syncResolved: false` if non-zero rows remain) so deleting a mistaken attribution restores the discrepancy rather than corrupting live synced Cash/Bank balances.
   - **Editing an attributed transaction (`existing.attributedFromSyncGroupId`):** Atomically adjusts the parent sync group by `(oldDelta - newDelta)`, keeping live synced Cash/Bank balances invariant across edits as well.
   - **Editing a grouped `sync_adjustment` row in `TransactionModal`:** Toggling `Deduct missing funds from spending budget` updates `affectsBudget` across all rows sharing `syncGroupId` so group budget settings stay synchronized.
   - **Undo (`restoreTransaction` / undo callbacks):** Restores both the transaction and any affected sync group rows atomically while validating non-negative resulting account balances.

5. **Backup Export & Import (`validateAndNormalizeBackup`):**
   - Validates optional `syncGroupId` (trimmed string), `syncResolved` (boolean), and `attributedFromSyncGroupId` (trimmed string) during JSON import while accepting v2 backups that omit them.

---

## 5. UI Components & User Flow

### 5.1 `SyncBalancesModal.tsx` (Live Preview + 1-Tap Save)
- Displays a live summary card as the user edits Wallet Cash and Bank App Balance:
  - Shows `Cash diff` (`+฿300` / `-฿120` / `No change`), `Bank diff`, and `Net budget impact` (`-฿700` when `Deduct missing...` is checked and net diff is negative, otherwise `฿0`).
  - When both diffs are `฿0`, indicates *"Balances match tracked amounts"* and disables redundant submission.
- Submitting saves immediately, closes the modal, and shows an undoable toast (`"Balances synced"`).

### 5.2 `CockpitView.tsx` (Unattributed Discrepancies Banner)
- Above **Recent Activity**, renders a compact **Unattributed Discrepancies** section whenever one or more sync groups in the active cycle are unresolved (`!resolved && (cashDiff !== 0 || bankDiff !== 0)`).
- Each card shows:
  - Sync date badge (`Yesterday`, `Today`, or `DD/MM`)
  - Remaining account badges (e.g., `Bank -฿1,000` • `Cash +฿300`) and net budget note (`Net -฿700 from budget`)
  - **Attribute** primary action button and **Keep Remainder** (mark resolved) secondary button (with Undo toast).
- In **Recent Activity** / `TransactionModal.tsx`, opening a `sync_adjustment` row that belongs to a `syncGroupId` also provides an **Attribute Discrepancy** button (reopening resolved groups if needed).

### 5.3 `AttributeDiscrepancyModal.tsx` (Dedicated Attribution Sheet)
- Accessible dialog (`role="dialog"`, `aria-modal="true"`, `Escape` and backdrop dismissal).
- **Header & Context Pill:** Shows the sync group's date and current unexplained `Cash` and `Bank` amounts.
- **Smart Defaults:**
  - If one account is negative and the other is positive (e.g., `Bank -฿1,000, Cash +฿300`), defaults mode to **Transfer** in the gap-reducing direction (`Bank → Cash`), or lets the user switch to **Spend** / **Income** in one tap.
  - Otherwise defaults to **Spend** on the negative account (or **Income** if only a positive surplus exists).
  - Defaults `effectiveDate` to the sync group's `effectiveDate` (with quick pills for Sync Date, Today, Yesterday, and custom date picker, including the pre-cycle `affectsBudget` checkbox whenever `effectiveDate < cycle.startDate`).
- **Live Remainder Preview:** As the user types an amount, displays *"Remaining after this entry: Cash ..., Bank ..."* (or *"Fully explained!"* when both reach `฿0`).
- **Widening-Gap Typo Guardrail:** If the candidate entry increases total absolute unexplained discrepancy (`|newCashDiff| + |newBankDiff| > |cashDiff| + |bankDiff|`), displays an inline amber warning requiring a second confirmation tap (`"Confirm Anyway"`). This catches typos like `฿5,000` vs `฿500` while still allowing out-of-order entry (e.g., entering a Cash spend before entering the Bank → Cash transfer that funded it).
- **Chained Entry Buttons:** Offers **"Save & Add Another"** whenever non-zero remainders will persist after saving, alongside **"Save & Done"**.

---

## 6. Testing Strategy

1. **Unit Tests (`src/logic/allowance.test.ts`):**
   - Paired `syncGroupId` Option A net-missing budget math (`Bank -1000, Cash +300` deducts `700`; net surplus `Bank -200, Cash +500` deducts `0`; `affectsBudget: false` deducts `0`).
   - Multiple independent `syncGroupId` events in the same cycle do not cross-cancel across different sync dates.
   - Legacy ungrouped `sync_adjustment` compatibility and `calculateMorningLock` behavior.
2. **Repository Integration Tests (`src/db/repository.test.ts`):**
   - Compound multi-step attribution (`Bank -1000, Cash +300` → `฿500` Bank→Cash transfer + `฿500` Bank spend + `฿200` Cash spend) verified in both forward and reverse entry orders, confirming live `onHand` and `bank` never change at any intermediate step and final sync rows auto-delete at `฿0`.
   - Attributing positive surplus as external non-budget `income` automatically updates the remaining group budget deduction from `-฿700` to `-฿1,000`.
   - Attributing pre-cycle (`effectiveDate < cycle.startDate`, `affectsBudget: false`) spend restores current-cycle budget while keeping live balances locked.
   - Reversible `deleteTransaction`, `updateTransaction`, and Undo restoration on attributed transactions fold deltas back into the parent `syncGroupId` without live-balance drift.
   - `resolveSyncDiscrepancy` state transitions and JSON backup export/import round-trip validation.
