# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.1] - 2026-12-29

### Added

- **Prettier** as a dev-only formatting dependency (`.prettierrc.json`:
  `printWidth: 100`, no semicolons, single quotes) with `npm run format` /
  `npm run format:check`. The repo is formatted; `format:check` runs in CI
  after `typecheck`, so drift fails the build instead of being caught in
  review. No runtime impact — the extension stays zero-dependency (prettier
  is a devDependency and is not in `files`).

- **`scripts/fake-pi.mjs`** — shared fakes (a recording `ExtensionAPI` and a
  scriptable `ExtensionContext`: notify/select/editor/custom) used by the test
  scripts, plus `npm run test:flow-ui` covering the read-only mode controller
  (tool swap/restore, persisted flags, plan↔spec exclusivity, planning-model
  hand-back) and the `/adx-config` editor (scope picker, write, change summary,
  `set` validation, `show` output).

### Changed

- **`src/index.ts` is now a composition root** (~1090 → ~415 lines): the
  `/adx-*` handlers moved to `commands.ts`, the plan/spec read-only modes to
  `mode-controller.ts`, and the `/adx-config` editor to `config-command.ts`.
  No behavior change — the entry point keeps the per-session state and wires
  the executor, the mode controller and the session-model switch.
- Pure formatting pass across `src/`, `scripts/`, `workflows/` and the docs
  (no behavior change; the smoke/e2e/gates/lock suites pass unchanged).

## [1.4.0] - 2026-12-18

Per-role model selection and a native config editor: `/adx-config` opens
pi's own settings-list UX (in-place toggles, searchable model pickers), and
each pipeline role (plan/build/verify/review/flow) can pin its own model.

### Added

- **Per-role model selection** (`models` config key): `plan` (plan/spec mode)
  and `build` (builder steps: build/finalize/summarize/…) switch the session
  model **live** at mode/step entry and restore the previous model when the
  mode or run ends — picking a model yourself during the run wins and cancels
  the restore. `verify`/`review`/`flow` select the `pi -p` children's model
  (precedence: workflow step `"model"` > `models.<role>` > `models.flow` >
  `ADX_FLOW_MODEL` > user default). Managed via `/adx-config` (model rows
  open a searchable picker with the registry's models),
  `/adx-config set models.<role>=<provider/model>` (empty value clears), the
  raw-JSON editor, and shown by `/adx-config show` with their origin.
- `@earendil-works/pi-tui` added as a peer dependency (provided by pi —
  powers the native settings list in `/adx-config`).

### Changed

- **`/adx-config` UX**: the command now **opens the config editor directly**
  (the formatted effective view moved to `/adx-config show`, replacing the old
  raw-JSON dump — aligned key/value rows with a hint and the value origin
  (`default` / `user` / `project`) per key, plus both config file paths with
  `(absent)` markers).
- The edit menu is now pi's **native settings list** (`SettingsList`, same UX
  as `/settings`): the cursor stays on the row, Enter/Space flips the value in
  place (no more full-menu re-render per change), model rows open a searchable
  picker that lands back on the row, and the exit notification lists exactly
  what changed. Raw-JSON editing round-trips through the text editor and
  reopens the menu. (Non-TUI sessions keep the previous select-based menu.)
- `edit` on a non-interactive session (no dialog UI) now explains to use
  `show`/`set` instead of silently cancelling.

## [1.3.0] - 2026-12-18

Bug fixes and improvements, focused on the never-stop machinery, the
auto-mode verify gate, and the reliability of sub-agents and the workflow
state.

### Added

- **`all_of` transition condition** — a recursive AND over nested conditions
  (`{ "type": "all_of", "conditions": [...] }`), usable in any workflow.
- `getModifiedFiles` now includes **new untracked files** (`git ls-files
--others --exclude-standard`) — the verifier and code reviewer previously
  never saw files a build had just created — and handles repos without a
  first commit.
- `npm run test:gates` — transition-condition engine + workflow gate-order
  test suite (`scripts/test-transition-gates.mjs`), wired into CI.

### Fixed

- **Auto-continue after a nudge**: `stepDoneCalled` survived a failed
  transition, silently disabling the never-stop auto-continue for the rest of
  the step when the agent stopped again without calling `flow_step_done`.
- **Auto/skip-review mode ignored failed criteria**: the build-verify `verify`
  step ordered `skip_review=true → commit_changes` before the "all criteria
  passed" gate, so `--adx-auto` runs never looped back to fix `failed`
  criteria and the recap presented them as done. The gate now uses
  `all_of [criteria all passed, skip_review]` and failures always go back to
  the builder (`build-verify` workflow v1.1.0).
- **Lost state updates**: `persist()` re-reads the state file under the
  cross-process lock (`mutateState`), closing the window where a flow child's
  `flow_meta` write landing between the executor's read and save was lost.
- **Sub-agent deadlock risk**: the child's stderr pipe was never drained — a
  chatty child filled the pipe buffer and blocked until the bogus 15-minute
  timeout fired. stderr is now consumed (and its tail included in error
  messages); stdout is capped while keeping the parsed tail.
- **Stale sub-agent reports**: the per-agent report file is deleted before
  each spawn, so a child that writes no report can no longer have the
  previous run's report read back as its output.
- **Prompt after a pi restart**: `restore()` re-entered the current step with
  the failure-flavored `nudgePrompt` (persisted `seenSteps` made it look like
  a failed-transition re-entry) instead of the neutral resume prompt.
- **Plan/spec mode prompts promised auto-continue** that never fires outside
  a running workflow; they now point to the correct recovery (a new user
  message / `/adx-resume`).
- `resolveTemplate` uses function replacements: `$&`, `$'` … patterns inside
  criteria text, params or step output are no longer expanded.
- `projectHash` fingerprints oversized (>5 MB) files by path+size+mtime
  instead of dropping them — a change there now correctly invalidates the
  verifier re-run short-circuit.

### Changed

- `/adx-run` refuses to start a second workflow while a run is active
  (inspect with `/adx-status`, abort with `/adx-cancel`).
- `/adx-config set` validates value types (booleans reject non-`true/false`,
  `defaultBuildWorkflow` only accepts `build` / `build-verify`).
- Workflow file discovery is deterministic (sorted within each directory) and
  warns once per invalid `*.workflow.json` file.
- Verifier/reviewer prompts and the plan/spec prompts updated accordingly
  (untracked files, honest resume semantics).

## [1.2.0] - 2026-11-14

### Added

- Plan-mode read-only guard now also covers code-executing tools
  (`ctx_execute`, `ctx_batch`, `codemode`), not just `bash`.

### Fixed

- Template-context caches cleared on `/new` session reset; footer badge
  spacing.

## [1.1.0] - 2026-11-14

### Changed

- `/new` and forked sessions start 100% clean (no legacy adoption, no
  inherited plan/run state); fixed the plan-mode exit vs launch persist race.

## [1.0.1] - 2026-11-12

### Changed

- Published to npm; README badge and install docs.

## [1.0.0] - 2026-11-12

### Added

- Initial public release: declarative plan → build → verify → review workflow
  engine for pi-coding-agent — isolated `pi -p` flow sub-agents (verifier,
  code reviewer), plan/spec/build modes, never-stop auto-continue, per-session
  state store with cross-process locking, TUI widgets, user/project config,
  bundled build / build-verify / commit / pr-review workflows, CI and npm
  publish.
