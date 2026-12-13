# Balance Sync Discrepancies Implementation Plan

**Goal:** Implement Paired Per-Sync Discrepancy Cards with live sync previews, Option A net-missing budget math, order-independent multi-cause attribution (`Spend`, `Transfer`, `Income`), reversible edits/deletes/undos, and full backup compatibility.

**Architecture:** Store paired Cash and Bank adjustments in the existing Dexie `transactions` table via `syncGroupId`, `syncResolved`, and `attributedFromSyncGroupId`. Keep `computeBalances`, `calculateMorningLock`, and `StatsView` pure functions, enforce live-balance invariance inside atomic `db.transaction('rw', ...)` blocks in `repository.ts`, and expose pending discrepancies in `CockpitView` with a dedicated `AttributeDiscrepancyModal`.

**Spec:** [2026-12-13-sync-discrepancies-design.md](../specs/2026-12-13-sync-discrepancies-design.md)

---

## Task 1: Schema & Pure Financial Engine (TDD)

**Files:**
- Modify: `src/db/schema.ts`
- Modify: `src/logic/allowance.ts`
- Modify: `src/logic/allowance.test.ts`

**Steps:**
1. Extend `Transaction` in `src/db/schema.ts` with `syncGroupId?: string`, `syncResolved?: boolean`, and `attributedFromSyncGroupId?: string`, and add Dexie `version(3)` indexing `syncGroupId` and `attributedFromSyncGroupId`.
2. Export a pure helper `deriveSyncDiscrepancyGroups(transactions: Transaction[])` (and `computeSyncBudgetDeduction(transactions: Transaction[])`) in `src/logic/allowance.ts` so `computeBalances`, `StatsView`, and `CockpitView` share one canonical grouping implementation.
3. Write failing unit tests in `src/logic/allowance.test.ts` covering:
   - Option A net-missing budget deduction (`Bank -1000, Cash +300` deducts `700`; net surplus `Bank -200, Cash +500` deducts `0`; `affectsBudget: false` deducts `0`).
   - Isolation between multiple `syncGroupId` events on different dates (no cross-group cancellation).
   - Legacy ungrouped `sync_adjustment` backward compatibility and `deriveSyncDiscrepancyGroups` ordering/resolution flags.
4. Update `computeBalances` in `src/logic/allowance.ts` until all unit tests pass (`npm test`).

---

## Task 2: Atomic Repository Operations & Backup Support (TDD)

**Files:**
- Modify: `src/db/repository.ts`
- Modify: `src/db/repository.test.ts`

**Steps:**
1. Write failing integration tests in `src/db/repository.test.ts` covering:
   - `syncActualBalances` assigning a shared `syncGroupId`, `syncResolved: false`, and returning `syncGroupId` (or `null` when both diffs are `0`), plus Undo support.
   - `attributeSyncDiscrepancy` handling multi-step compound attribution (`Bank -1000, Cash +300` → `฿500` Bank→Cash transfer + `฿500` Bank spend + `฿200` Cash spend) in both forward and reverse order with zero live-balance drift at every intermediate step and auto-cleanup of `0`-amount sync rows.
   - Attributing a positive surplus as external non-budget `income` shifting net group budget deduction from `-฿700` to `-฿1,000`.
   - Attributing a pre-cycle (`effectiveDate < cycle.startDate`, `affectsBudget: false`) spend restoring current-cycle budget while preserving live balances.
   - Reversible `deleteTransaction`, `updateTransaction`, and `restoreTransaction` on attributed transactions (`attributedFromSyncGroupId`) folding balance deltas back into the parent sync group without altering live balances, plus synchronized `affectsBudget` updates across grouped `sync_adjustment` rows.
   - `resolveSyncDiscrepancy` toggling `syncResolved` and JSON backup export/import validation of the new optional fields (plus v2 backup backward compatibility).
2. Implement `syncActualBalances`, `attributeSyncDiscrepancy`, `resolveSyncDiscrepancy`, grouped `sync_adjustment` updates, reversible attributed transaction mutations, and `validateAndNormalizeBackup` updates in `src/db/repository.ts`.
3. Verify all unit and integration tests pass (`npm test`).

---

## Task 3: Stats Consistency & Live Sync Preview Modal

**Files:**
- Modify: `src/components/StatsView.tsx`
- Modify: `src/components/SyncBalancesModal.tsx`

**Steps:**
1. Update `StatsView.tsx` to compute `budgetSyncDeductions` via `computeSyncBudgetDeduction(transactions)` from `src/logic/allowance.ts` so `Budget Used` and `Unlogged Sync` match `CockpitView` to the satang.
2. Enhance `SyncBalancesModal.tsx` with a live discrepancy preview card showing `Cash diff`, `Bank diff`, and `Net budget impact` as the user types, disabling no-op submission when both diffs are `฿0`, and wiring Undo support on save.

---

## Task 4: Attribution Sheet, Cockpit Banner & Modal Entry Points

**Files:**
- Create: `src/components/AttributeDiscrepancyModal.tsx`
- Modify: `src/components/CockpitView.tsx`
- Modify: `src/components/TransactionModal.tsx`
- Modify: `src/App.tsx`

**Steps:**
1. Build `AttributeDiscrepancyModal.tsx` with accessible dialog semantics (`role="dialog"`, `aria-modal="true"`, `Escape`/backdrop close), smart mode/account defaults (`Transfer` in gap-reducing direction when signs oppose, otherwise `Spend`/`Income`), quick date pills + pre-cycle budget toggle, live *"Remaining after this entry"* preview, two-tap widening-gap typo confirmation, and **"Save & Add Another"** / **"Save & Done"** actions with Undo toast callbacks.
2. Add the **Unattributed Discrepancies** section above Recent Activity in `CockpitView.tsx` with **Attribute** and **Keep Remainder** (undoable `resolveSyncDiscrepancy`) actions, plus group net-budget context.
3. Add an **Attribute Discrepancy** shortcut button in `TransactionModal.tsx` when inspecting a grouped `sync_adjustment` row from Recent Activity.
4. Wire `AttributeDiscrepancyModal` state and callbacks in `src/App.tsx`.

---

## Task 5: Full Verification

**Steps:**
1. Run `npm test` (Vitest unit + integration suites).
2. Run `npm run lint` (ESLint flat config, zero warnings/errors).
3. Run `npm run build` (`tsc -b && vite build` production PWA bundle).
