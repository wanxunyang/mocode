# Work-app Scheduled Tasks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add sidebar-managed scheduled tasks that persist run results and send only success/failure email notifications.

**Architecture:** Reuse the existing core cron/scheduler/job/mail pipeline for durable background execution, adding schedule metadata and run records. Work-app main exposes validated IPC over that data and the renderer provides a dedicated sidebar page.

**Tech Stack:** TypeScript ESM, Node test runner, Electron IPC/preload, existing cron/job store, nodemailer.

**Spec:** `docs/superpowers/specs/2026-11-27-work-app-scheduled-tasks-design.md`

## Global Constraints

- Do not send start emails; only terminal success/failure results may notify.
- Notification failures are best-effort and must not change the job result.
- Preserve existing CLI schedule/webhook behavior.
- Keep renderer isolated from filesystem, SMTP, and bare cross-package imports.
- Use atomic JSON persistence and validate all IPC inputs in the main process.
- Commit only this feature and tests with an English Conventional Commit message.

## Review Focus

- A schedule that has no email configuration still runs and records `notification: skipped` — tested in core result notification tests.
- SMTP failure never changes a successful/failed job into a notification failure — tested in result notification tests.
- Disabled schedules and duplicate cron minutes do not create duplicate runs — tested in daemon tests.
- Work-app cannot escape a selected workspace through arbitrary paths — tested in IPC/domain tests.
- Restart/reload reads old schedules and run records without losing terminal state — tested in store tests.

---

### Task 1: Core schedule result chain

**Files:**
- Modify: `src/schedule/store.ts`, `src/schedule/daemon.ts`, `src/jobs/store.ts`, `src/jobs/launch.ts`, `src/jobs/runner.ts`, `src/mail/index.ts`
- Create: `src/schedule/runs.ts`, `src/mail/result-notification.ts`
- Test: `tests/schedule/store.test.ts`, `tests/schedule/daemon.test.ts`, `tests/schedule/result-notification.test.ts`

**Interfaces:**
- `ScheduleRecord` carries optional work-app metadata (`projectId`, `projectRoot`, `notifyEmail`).
- `ScheduleRunRecord` is persisted by schedule id and references the job id.
- `sendScheduleResultNotification(input)` returns `sent | skipped | failed` and never throws.
- `launchBackgroundJob` accepts schedule metadata and persists it on `JobRecord`.

- [ ] Write failing tests for metadata persistence, run records, terminal result notification rules, and no duplicate tick.
- [ ] Run targeted tests and confirm they fail because the new interfaces are absent.
- [ ] Implement the minimal stores, metadata propagation, daemon run creation/finalization, and mail result sender. Keep existing webhook notification unchanged.
- [ ] Run targeted tests and then the root test suite.

### Task 2: Work-app schedule domain and IPC

**Files:**
- Create: `packages/work-app/src/schedules.ts`
- Modify: `packages/work-app/src/main.ts`, `packages/work-app/src/renderer/preload.ts`
- Test: `tests/work-app/schedules.test.ts`

**Interfaces:**
- Domain functions validate schedule input, map project ids to absolute roots, and return renderer-safe schedule/run/log views.
- Preload exposes `scheduleList`, `scheduleSave`, `scheduleDelete`, `scheduleToggle`, `scheduleRunNow`, `scheduleRuns`, and `scheduleJobLog`.

- [ ] Write failing domain tests for project mapping, invalid cron/path rejection, run-now metadata, and result/log views.
- [ ] Run the targeted test and confirm the expected missing-module failure.
- [ ] Implement the domain module and IPC handlers; use the existing background job launcher/daemon contract without exposing arbitrary command execution.
- [ ] Run work-app tests and desktop typecheck.

### Task 3: Sidebar management page

**Files:**
- Modify: `packages/work-app/src/renderer/index.html`, `packages/work-app/src/renderer/renderer.ts`, `packages/work-app/src/renderer/style.css`, `packages/work-app/src/i18n/locales.ts`
- Test: `tests/work-app/schedules-render.test.ts`

**Interfaces:**
- Add `nav-schedules` to primary navigation and a dedicated schedule view in the existing full-page view slot.
- Render empty/list/form/history states with localized labels and result status.
- Wire create/edit/toggle/delete/run-now/history actions through preload only.

- [ ] Write failing pure rendering/state tests for empty schedules, enabled/disabled status, and success/failure history.
- [ ] Run them and confirm the missing renderer behavior.
- [ ] Implement the smallest page using existing icon, toast, modal, and i18n conventions.
- [ ] Run renderer tests and desktop typecheck.

### Task 4: Full verification and commit

**Files:**
- All feature files and tests from Tasks 1–3.

- [ ] Run targeted core and work-app tests.
- [ ] Run `npm test`.
- [ ] Run `npm run typecheck` and `npm run typecheck --workspace mocode-desktop`.
- [ ] Review the diff, fix regressions, and commit only feature files with `feat: add work-app scheduled tasks`.
