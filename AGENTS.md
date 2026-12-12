---
description: Architectural invariants, single-source routing/state rules, and live browser safety for Flow_Vids_Studio.
---

# Flow_Vids_Studio Architectural & Operational Invariants

## 1. Single Authoritative Planner (No Split-Brain Routing or Cost Math)
- `planFlowTaskExecution` (`src/domain/execution-planner.ts`) and `canWorkerClaimTask` (`src/domain/scheduler-rules.ts`) are the **ONLY** source of truth for Flow model selection, browser compatibility, lock enforcement, and credit cost calculation.
- **NEVER** reimplement `effectiveModelId`, fallback, or credit estimation logic inside `pipeline-orchestrator.ts` or UI helpers.
- **NEVER** fall back to `task.estimatedCredits` for a credit-billed model when live probe metadata mismatches duration/model (`0`-cost fallback causes depleted browsers to loop endlessly).
- **NEVER** allow non-Ultra browsers to claim or pay credits for a project explicitly set to an unlimited/0-credit model (such as `veo_3_1_lite_low_priority`).

## 2. Fail-Closed Truthful Runtime & UI State
- `pending` means unstarted (`待运行`) by default. UI badges **MUST ONLY** show `排队中` when `segment.id` is in the backend's authoritative `pipeline.queuedSegmentIds` while `pipeline.running && !pipeline.stopping`.
- Never leave a project in `status = 'running'` when `pipeline.running === false` and no segments are in-flight; always reconcile via `reconcileProjectStatus` (`src/domain/pipeline-state-machine.ts`).
- Driver stages must advance **only** after observed action acceptance; never emit synthetic placeholder percentages during pre-submit stages.

## 3. Zero Dead-Code Accumulation
- Whenever a component, driver path, or model policy is superseded, remove the obsolete file/code immediately in the same change and update tests cleanly rather than leaving diverging legacy twins behind.

## 4. Live Browser & Credit Safety
- **NEVER** kill, restart, or terminate any running `chrome.exe` process unless explicitly ordered by the user.
- **NEVER** spend paid Pro credits unapproved during diagnostics or automated verification; respect `0`-credit constraints and user approvals.
- Before editing automation or scheduler code for a live failure, inspect live runtime state read-only (`GET /api/snapshot`, `GET /api/debug/state`, `POST /api/debug/inspect-tab`).

## 5. Regression Matrix Invariant
- Every scheduler, model routing, or state-machine change must include automated tests covering:
  1. Multi-browser heterogeneous pool (Ultra unlimited + Pro paid + depleted 0-credit accounts),
  2. Single-segment `rerunSegment` alongside sibling `pending` segments (verifying `queuedSegmentIds` precision), and
  3. Unschedulable model auto-pause without false `running` lockup.
