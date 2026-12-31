# Changelog

All notable changes to VibeForge are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/): a version, a date, and an [Unreleased] section for what is on `main` but not tagged yet. Versioning rules are in [CONTRIBUTING.md](CONTRIBUTING.md). The notes for each tagged version are the ones published on its [GitHub Release](https://github.com/L0nE-F0x/VibeForge/releases).

## [Unreleased]

## [4.15.0] - 2026-12-31

Keep multiple subscriptions per coding CLI side by side and switch accounts in one click without storing keys or leaving your flow.

### Added

- **Multi-account support with one-click switching.** Add multiple subscription accounts per provider in **Settings → Accounts** for **Claude** (`CLAUDE_CONFIG_DIR`), **OpenAI / Codex** (`CODEX_HOME`), **Google / Gemini CLI** (`GEMINI_CLI_HOME`), and extensible providers (`grok`, `kimi`, `copilot`). Switch accounts in one click from Code's toolbar, the **Plan limits** popover, **Ctrl+K**, or **Settings → Accounts**. Idle Code panes seamlessly resume on the newly selected account while busy or typing sessions keep running untouched with a one-click Move chip, open Code shells follow switches through managed PATH shims, and **Viby** and **Plan limits** update automatically. For **Google / Antigravity CLI**, VibeForge honestly notes its single-login keyring limitation and provides a **Switch login in terminal** helper (`agy logout` + `agy login`) without touching OAuth tokens. Users with one account per provider see no changes and VibeForge does not read local CLI credential files until a provider has two or more accounts.

## [4.14.0] - 2026-12-30

Give **Viby** a whole job in one message, and it carries on until every part is done.

### Changed

- **Viby finishes the job.** Ask for several things at once, such as *"look at this project, make three agents with their own skills, open them and let me know"*. After each round of steps Viby sees how they went, does what is left, and stops only when all of it is done or it needs you. Before, it could stop after a first look at the project.
- **Reports in plain words.** Viby tells you what it made, what each thing is for and what didn't work. It no longer shows what a command printed as its answer. The output is still there when you click the command under the reply.
- If you say something while Viby's steps run, it answers and then goes back to the job.
- If the planner drops out halfway, Viby says what was done and what is left, so you can say *"keep going"*.

### Fixed

- An answer from Viby could be replaced by a list of steps, or mention agents and skills from an earlier, unrelated request.
- A planner that repeats steps it has already carried out can no longer create the same agent or send the same message twice.
- With **Ask only for risky actions**, commands joined with `;` that only read files run without waiting for **Go**, as those joined with `&&` did.

### Security

- A command hidden behind an escaped quote could pass as one that only reads. Each part of the command is now checked.

## [4.13.2] - 2026-12-30

### Fixed

- Short-lived terminals release scrollback memory sooner. A pane that opens just after a command exits still shows its final screen.
- **Mark done** removes a waiting task from the queue and keeps you on the board. Applying a task or routine copy also prevents a second review action or a new run from racing it.
- The **Viewer** pages through long files and avoids expanding deeply nested JSON into a huge preview. **Find** and line selection work across pages. **Source** switches back to **Formatted**, and line links go to the original source.
- **Live** previews refresh when a generator replaces an image at the same path, including during a burst of file changes. Turning off **Live** releases the file watch. The side browser batches errors and stops collecting them when hidden.
- Viby keeps an external terminal open if it cannot verify which conversation to resume. Crash recovery distinguishes agents with similar names, and session discovery reads only the start of large logs.
- A large event from a Claude planner no longer prevents Viby from receiving the next reply. Reply tracking reads bursts of CLI output in small chunks and skips individual log records larger than 16 MiB without changing the log on disk.

## [4.13.1] - 2026-12-30

### Fixed

- **Builds clearing large caches.** VibeForge could freeze for minutes when a build deleted many files with **Files** or a **Live** preview open. The file watcher now skips folders such as `target`, `node_modules` and `dist` entirely.
- **CLI menu summaries.** A long highlighted option could crash VibeForge when the menu had no question above it. Long single-line questions now appear only once, and VibeForge ignores a highlighted row with no label.

## [4.13.0] - 2026-12-29

A major product and performance overhaul: **Interactive Review Studio** with split/intraline diffs and Routine copy review, **Task Pipelines** with dependencies and checklists, **Workspace Services**, **Side Browser & Viewer error/quote bridges**, live Git-aware **Files** with `Ctrl+P` Quick File Finder and live Viewer reload, **Power Terminals**, a universal **`SKILL.md` Bridge** with agent context budgets, the **`Pi` Local AI harness** and Google Colab GPU notebook, **per-workspace token tracking**, scoped **`Ctrl+K`** and instant **Settings search**, and full **Remote & Phone** diff/launch parity — backed by deep speed and reliability improvements across the entire app.

### Added

- **Interactive Review Studio & pre-launch CLI parity.** Upgraded diff review (`DiffReview`) with a **Split / Unified** view toggle, word-level intraline diff highlights, on-demand **+20 lines** context expansion, **Shift+Click** multi-line range review notes, keyboard navigation (`j`/`k`/`v`/`n`/`p`), lazy card mounting, one-click **Open in Viewer** and **Copy path**, isolated **Routine** copy diff review with partial file **Apply** and multi-folder target selection, and **Continue with notes** directly on finished Tasks and Runs. Unified pre-launch **Model**, **Effort**, **Mode**, and Antigravity Orchestrator controls across **Agents**, **Tasks**, **Routines**, and **Chat**.
- **Task Pipelines, DAG dependencies & interactive checklists.** Tasks can now declare upstream `blockedBy` dependencies (with cycle validation, visual blocked badges, and automatic upstream outcome handoff into downstream prompts), opt into explicit **Start when dependencies finish** queueing (never auto-triggering silently on create/save), track interactive acceptance checklists, and clear finished cards with **Clear done** (with Undo), backed by full Viby parity.
- **Workspace Playbooks & Companion Services.** Auto-discovers repository scripts (`package.json`, `Makefile`, `justfile`, `Cargo.toml`, `pyproject.toml`) alongside optional `.vibeforge/playbook.yaml` service definitions and `Workspace.services`. Code's toolbar **Services** popover lists managed background services with Start, Stop, Restart, Open terminal, detected `localhost` URL → Side Browser, **Send output to CLI**, and Add custom service, plus Viby `inspect("services")` and `start-service`/`stop-service` steps.
- **Side Browser & Viewer Dev-Loop Bridge.** Code's Side Browser now captures secret-scrubbed console warnings/errors and HTTP ≥ 400 responses into a bounded drawer (cleared on reload, hide, clear data, and App Lock) with one-click **Send errors to CLI**, alongside Desktop/Tablet/Mobile viewport presets, zoom controls, find in page, and Shift+Click hard reload. Code's `DocumentViewer` gains an in-context find bar with match stepping and clickable line numbers + **Shift+Click** range selection (`Lstart-end`) with **Quote to CLI** and **Copy quote**.
- **Live File Watcher, Git-Aware Files panel, `Ctrl+P` Quick File Finder & Live Viewer Hot-Reload.** Added workspace file watching (respecting ignore rules and cleared on App Lock/quit), Git status badges (`M`/`A`/`D`/`R`/`U`) with a **Changed** filter, Copy relative path, and double-click to open in Viewer (preserving single-click terminal path insertion), fuzzy **`Ctrl+P`** (`Ctrl+Alt+P` from terminals) Quick File Finder opening directly in Viewer, and silent `Live` hot-reload in Viewer preserving zoom and scroll.
- **Command-Aware Power Terminals.** Added Regex, Case-sensitive, and Whole-word scrollback search with highlight-all xterm buffer decorations (preserving user selection), OSC 133 + Enter prompt markers with **`Ctrl+Alt+↑/↓`** command jumping, **Copy last command output**, **Clear terminal**, **`Ctrl+Shift+Arrows`** 2D spatial pane focus, **`Ctrl+=/−/0`** per-terminal font zoom, and relative subfolder chips on pane title bars.
- **Universal `SKILL.md` Bridge, Duplicate & Agent Context Budget Meter.** Import and export portable `SKILL.md` definitions across workspace and user `.claude/skills`, `.agents/skills`, and `.vibeforge/skills` directories (with Protected Paths enforcement), duplicate existing skills in one click, and inspect each Agent's live preamble + memory + skills token **Context budget** meter.
- **`Pi` Local AI harness, Google Colab GPU notebook & 3-slot warm Viby planner pool.** Added **Pi** as a fourth keyless Local AI coding harness alongside OpenCode, Claude Code, and Codex, shipped a ready-to-upload Tailscale-tunneled Google Colab GPU notebook (`docs/colab-local-ai.ipynb`), raised non-loopback `probeLocalServer` timeouts with vLLM `max_model_len` parsing, expanded Viby's warm planner pool to 3 LRU slots across threads, and added streaming early-say support for cold/image Claude, Codex, and Grok turns.
- **Workspace token attribution & pooled usage diagnostics.** Local usage tracking now records per-folder daily token counts and renders a **Top Workspaces** breakdown in **Tokens** (respecting Streamer Mode and jumping straight to Code on click), while displaying `waitingMachines` alongside already-pooled Sync peers.
- **Scoped `Ctrl+K` Omnibox, instant Settings search & Remote/Phone diff + launch parity.** Added prefix scopes in `Ctrl+K` (`>` commands, `/` workspace files, `@` agents & sessions, `#` tasks & routines, `!` workspaces), instant search filtering in **Settings**, and Desktop Remote + Phone Companion parity for launch options (`model`, `effort`, `cliMode`, `copy`, `autoReply`, `swarm`) plus scrubbed diff inspection (`GET /api/diff`) and partial Apply/Discard (`POST /api/copy/apply|discard`) enforcing Read-Only (`403`) and App Lock (`423`).

### Changed

- **Runtime, storage, terminal, companion and Home performance overhaul.** Eliminated unconditional palette/tray/dbus storms on window focus and redundant `fsyncSync` writes on workspace selection; cached `readLayout()` and `RunDesk.sizes`; batched SQLite `RunIndex` writes (`markAllOpened`, `indexMissingText`); skipped redundant live 2.5 MB scrollback reloads in `RunDetail` and global task/routine refetches on `"working"` ticks; removed duplicate TUI secret-scrub regex passes and O(N × PIDs) `/proc` storms in `SessionTracker` and `pty-host.cjs`; throttled terminal resize reflows, released hidden maximized panes from `WebglPool`, and paused idle ZERG MODE polling; cached `OrchestratorDesk.view()` directory reads, kept Piper warm across sentences, eliminated Sherpa Python `*args` unpacking overhead, added ETag/`304` static caching + cached `MainText` in `companion-http.ts`, moved `RemoteClient` decompression to async `zlib.gunzip` with throttled `touchSeen`, and memoized `Home` derived views.

### Fixed

- **CLI folder-move reply tracking, Sync-during-run snapshots & Library Sync defaults.** Shell CLIs that `cd` mid-turn now resolve end-of-turn replies using both startup and live `programCwd`; Sync edits arriving during a run are separated from run diffs and *Put files back*; Library Sync preserves Agent `(model, effort, cliMode, agyOrchestrator)` defaults; and Omarchy multi-account `CODEX_HOME` is honored in `codexHasGlobalAgentsMd`.
- **Computer Use `zoom` coordinates, clipboard safety & Viby data integrity.** Fixed `zoom` click coordinate scaling to add crop origin `(cropX, cropY)`; preserved binary/image clipboards during `pasteText()`; wired `ramblesAdapter` and prevented `ramble-send` from deleting rambles while Viby is busy; preserved corrupt `viby-proactive.json`, `rambles/inbox.json`, and `remote.json` backups instead of silently clobbering them; added Silero VAD + phantom filtering to dictation; and queued concurrent Proactive Voice calls safely.
- **Viewer, OpenCode/Codex tracking & test isolation fixes.** Fixed 3D wireframe `gl.LINES` rendering, OS fullscreen sync, relative Markdown links, symlink `"Reveal in Files"`, OpenCode multi-session interleaving, Codex >48h ZERG MODE tracking, Routine engine overrides, `onPaneInput` pre-Enter reset, and bare `os.homedir()` reads in tests.

## [4.12.0] - 2026-12-29

An integrated **File Viewer** inside Code with native `vibeforge show` CLI support, effortless Viby voice-to-viewer control, full-interior Expand and Fullscreen modes, and premier image, media, document and 3D viewing — rolled together with the end-to-end Viby orchestration, Watch, session restore and panel reliability overhaul and dependency updates.

### Added

- **Integrated File Viewer in Code.** Upgraded Code's slide-out **Preview** tab into a dedicated **Viewer** (`Ctrl+Alt+V`) backed by a token-gated, streaming `vf-viewer://` local media protocol (supporting HTTP byte-range seeking without buffering large artifacts into memory, live App Lock and Protected Paths enforcement, and active-content isolation for SVGs and HTML). Includes fit/1:1/cursor-anchored zoom, pan, 90° rotation, transparency checkerboard backdrops, Copy image, related-file filmstrip navigation, Recent Outputs discovery, drag-and-drop, streaming video/audio playback with speed and loop controls, native PDF rendering, isolated sandboxed HTML preview with Source toggle, rendered/source Markdown, formatted JSON, CSV/TSV tables, syntax-highlighted code with in-file filtering, and interactive 3D model preview (`.stl`, `.obj`, `.glb`).
- **Full-interior Expand, Restore, and Fullscreen modes.** Preserves draggable side-panel resizing and adds one-click **Expand** (`F`) across the entire VibeForge interior while keeping the top/left navigation bar visible and leaving active terminals untouched without reflow, with instant **Restore** (`Esc`) back to the exact previous width and true **Fullscreen** (`Shift+F`).
- **Native `vibeforge show` CLI and effortless Viby voice-to-viewer orchestration.** Coding agents can present generated artifacts directly inside VibeForge via `vibeforge show [--expand | --fullscreen] [--focus] [--title "…"] [--line N] <path>…` (alias `vibeforge view`). Saying *"show that in the viewer"*, *"show the image in the viewer"*, *"expand the viewer"*, *"fullscreen the viewer"*, *"restore the viewer"*, or *"next image"* resolves recent outputs and explicit paths via `ViewerDesk` (grouping same-folder batches into the filmstrip and asking concisely when unrelated candidates are genuinely ambiguous), adds `inspect(artifacts)` and `inspect(viewer)`, and adds one-click **View** chips on Viby agent notes plus right-click **Open in Viewer** menus in Code's Files panel.

### Changed

- **Updated bundled dependencies.** Rolled in the latest npm dependency updates (#315).

### Fixed

- **Watch targeting, permissions, live dialog sync, and verification.** Active-Watch actions (`watch` `change`, `stop`, `add`, `remove`) now recognize omitted targets, `"active watch"`, exact active Watch UUIDs, and stale or mistyped Watch UUIDs without feeding them into CLI session resolution or overwriting watched session membership. Permission parsing (`allow=prompts,merge,push,discard,start`, `allow=all`, `allow=none`, `permissions=...`, and JSON payloads) preserves exact requested toggles, rejects unknown permission tokens loudly, never grants unrequested flags, keeps `Go` confirmation gates intact, syncs live into any open **Change the watch** modal without clobbering untouched fields on Save, adds permission toggle chips on waiting Watch cards, and verifies all five individual permission flags, goal, cutoff, watched sessions, and separate per-session Auto-reply state before reporting success.
- **Watch auto-approval of stuck CLI command prompts (`"Run this command."` → `"1. Yes, run this command"`).** Narrow multi-column terminal wrapping, ticking status-bar/tray clocks, Antigravity/Gemini/Codex/Claude approval wording, and truncated preview lines no longer hide live command prompts from `needsYou` detection or menu parsing. Codex Watch side-turns use a dedicated side-turn schema without the `confirmWaiting`/`hangup` rejection trap and accept option-echo answers (`"1. Yes, run this command"`, `"Option 1"`) while strictly rejecting persistent/session-wide options and folder-trust prompts. Enabling `prompts` via Watch changes immediately clears previously latched prompt keys and sweeps already-waiting prompts without needing new terminal output; periodic sweeps recover transient misses; pressing prompt wakes keep reserved hourly headroom alongside a fail-closed safe-command fallback (`read`/`low` risk only); and per-session Auto-reply persists across resumed PTYs.
- **Multi-step continuation after intermediate reads and crash recovery.** Approved multi-step recovery plans now create and preserve a durable `VibyObjective` with full approved scope across read-first turns (`inspect("diagnostics")`, `inspect("cutoff")`, etc.) and post-OOM session resets, carry objective context into every follow-up round, catch premature empty-step summaries (`"I'll..."`, `"Let me..."`), distinguish structural app-owned inspections from untrusted external content under default **Ask only for risky** mode, execute leading/1-step observe turns and recoverable partial-skip adaptations without repeating already-succeeded side effects, and surface `pty-host` OOM/crash exits (`HOST_STOPPED`) in cut-off recovery and problem diagnostics. Action reporting now distinguishes all ten lifecycle states (`planned`, `accepted`, `launched`, `attached`, `working`, `waiting`, `completed`, `skipped`, `blocked`, `failed`) and overrides optimistic pre-execution claims whenever backend and UI state disagree.
- **Multi-agent session identity, panel attachment, and conversation-lock protection.** Live session tracking now resolves per-PID open file descriptors and command-line arguments (including Antigravity brain conversations) so multiple same-engine CLIs working concurrently in one folder each keep their own exact session ID, backed by prompt/preamble-matched post-crash disk recovery excluding claimed IDs. Resuming saved runs never falls back to bare `--last`/`--continue` across multi-agent folders, preserves full `(model, effort, cliMode, paneId)` launch options across restarts, deterministically attaches resumed PTYs 1-to-1 into saved Code panes (clearing `"Continue its session"` placeholders and disambiguating twin agents), and detects and recovers from CLI conversation locks (`"This conversation is open in another app"`) without disturbing sibling panes.
- **Workspace-scoped session stopping and stale panel closure.** `stop` now awaits bounded PTY exit and supports atomic `closePane=true`, while native `workbench` `close-panes` (`scope=exited|idle|stale|all`, including stale folder-trust prompts) closes targeted panels strictly inside the resolved workspace without switching active workspace focus, popping blocking browser `confirm()` dialogs, falling back to UI clicks, or affecting other workspaces.
- **Model, engine, and effort allocation and action contracts.** `validateLaunchConfig` now enforces vendor model-family ownership across `start`, `agent`, `task`, `routine`, and `chat`; `resolvePlan` infers the owning CLI from requested models (such as `GPT-6.3 Astra` → `codex`) instead of silently falling back to the default engine; heterogeneous multi-CLI prompts recognize model names in intent guards; `codexModels` honors Omarchy multi-account `CODEX_HOME`; saved Agents persist and propagate `(model, effort, cliMode)` defaults across launches, tasks, routines, and chats; `PlanWorkspace` surfaces project specification files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.vibeforge/`); and `"remote"` is supported in `show` navigation.

## [4.11.1] - 2026-12-28

Code's collapsed Workspaces sidebar now keeps your active filters and sorting across collapse and expand transitions and supports every workspace right-click and keyboard context-menu action beside the strip.

### Fixed

- **Code's collapsed Workspaces sidebar keeps your filters and supports right-click menus.** Collapsing the Workspaces panel now preserves active filters, sorting, grouping, search and category tabs across collapse/expand and narrow-stage transitions, and every workspace context-menu action (side-by-side, Start with agent, Open folder/branch/copy setup, Sync, Mute/Unmute, Rename, Categories, New category and Remove) works from the collapsed strip via right-click or keyboard (`Shift`+`F10` / Menu key), positioned beside the strip without clipping.

## [4.11.0] - 2026-12-27

A faster, lighter multi-tab Browser with Quick Tab Search, an optional Bookmarks bar, a Recently closed list, and adjustable tab sleeping and memory controls.

### Added

- **Quick Tab Search (`Ctrl+Shift+A`) in the Browser.** Search across open tabs and recently closed tabs from the keyboard or the search button at the right end of the tab strip, see which tabs are awake or asleep, and sleep or close background tabs right from the list.
- **Optional Bookmarks Bar (`Ctrl+Alt+B`) and bookmark search & rename.** Toggle a slim horizontal bookmarks strip beneath the Browser address bar from the **⋯** menu or with `Ctrl+Alt+B` (click to open, middle-click for background tab, drag to reorder, right-click to rename or remove), and filter or rename bookmarks inline in the Bookmarks drawer.
- **Recently closed tabs list.** Pick any of your last 25 closed tabs to reopen directly from the History drawer or Quick Tab Search instead of stepping back one tab at a time.
- **Smarter tab sleeping & memory controls.** Choose when idle background tabs go to sleep in the Browser **⋯** menu (**15 min**, **30 min** default, **1 hour**, **2 hours**, or **Never**), see awake/sleeping tab counts with approximate memory usage, and put eligible background tabs to sleep immediately with **Sleep idle tabs now** (or by asking Viby). When sleeping is enabled, VibeForge also keeps at most 10 background tabs awake at once, automatically sleeping the oldest untouched eligible tab while never touching pinned tabs, active media, uploads, or pages with typed text.

### Changed

- **Faster, lighter multi-tab Browser.** Routine browser session and icon saves now run asynchronously off the main thread without blocking clicks or typing; live browser updates no longer re-send inline base64 site icons on every loading or title tick; the rail audio indicator uses its own lightweight event; the hidden Browser view skips React re-renders while you work in other views; and address bar suggestions and top sites run against an incremental pre-parsed history index with light input debouncing.

## [4.10.1] - 2026-12-26

Notifications no longer shrink the web page you are watching or reading, and the Browser's new tab button follows your tabs.

### Changed

- **The new tab button follows your tabs.** In the **Browser**, **New tab** now sits just right of the last tab and moves along as you open and close them. When the strip is full, the tabs scroll and the button stays at its right end.

### Fixed

- **Notifications no longer resize the web page you're on.** In the **Browser** and in **Code**'s side browser, a notification, a reminder's card or Viby's announcement used to shrink the page to make room for itself, so a video or a site jumped each time one came and went. They now show on top of the page, which keeps its size and the keyboard. They also show while a page is in full screen, where they used to stay hidden behind it.

## [4.10.0] - 2026-12-26

Steer multi-workspace coding teams end to end through Viby and your phone, with pre-card and bulk per-session Auto-reply, a live objective ledger, and verified spoken and written reports.

### Added

- **Pre-card and bulk per-session Auto-reply.** Turn per-session **Auto-reply** on or off for any live coding CLI before any status or question card appears — singly or in bulk across selected sessions or workspaces — via Viby (`talk` `auto-reply` / `stop-auto-reply`, or `start` with `autoReply: true`), the desktop **Running** list, or a paired writable phone (`POST /api/orchestrator/autoReply`). Stays strictly independent of **Keep watch** (neither toggles or widens the other), keeps merge/push/delete/spend/approval decisions with you, stays in memory only, and ends on **App Lock** or starting a new conversation.
- **Complete headless Viby orchestration & inspect parity.** Added native headless steps for `talk` (`auto-reply`, `stop-auto-reply`, `draft`, `dismiss`), `workspace` (`mute`, `unmute`, `select`, `open-branch`, category create/rename/move/delete/assign/unassign, and undoable `deleteFiles=true` trash removal), `agent` (`drop-proposal`; `keep-proposal` remains strictly user-only), `routine` (`apply`, `discard`), `task` (`say` and partial file `apply`), `run` (`restore`), `workbench` (`tile-panes`, `one-row`, `single-pane`, `continue-cutoff`, `ramble-send`, `ramble-delete`, `ramble-clear`), and `inspect` (`watch`, `sessions`/`auto-reply`, `questions`/`messages`, `rambles`, `cutoff`, `proactive`, `updates`, `proposals`).
- **Durable `VibyObjective` ledger, authoritative postcondition verification, and phone reconnect parity.** Multi-step plans track verified completions, asynchronously *"started and working"* sessions, pending items, and blockers across turns, post-**Go** continuation, and phone reconnects (`OrchestratorView.objective`, `OrchestratorView.runningStatuses`, and expanded mobile `stepPatch` pre-launch fields), backed by comprehensive documentation in `docs/viby-headless-orchestration.md`.

### Fixed

- **Chained launches into Watch and Auto-reply in one plan.** Synthesized planned `start` and `adopt` sessions (`new:<stepId>`) into `PlanContext.running` and substituted live `ptyId`s at runtime before downstream `watch`, `talk`, `tell`, `inspect`, `read`, `stop`, `key`, and `show` steps so newly launched CLIs are never skipped.
- **Duplicate agent instance targeting & bulk sets.** Disambiguated identical agents running in the same workspace via deterministic handles and ordinals (`#1`, `#2`) and supported bulk set expansion for `watch`, `talk` (`auto-reply`/`stop-auto-reply`/`stop`), multi-target `tell`, and bulk `stop` while keeping single-target actions strictly unambiguous.
- **Multi-step loop breakouts, Auto-reply state wipes, and raw/contradictory completion receipts.** Expanded in-loop execution to all safe auto-runnable step kinds and interleaved observe batches, added automatic post-**Go** continuation, preserved `link.auto` across follow-up `tell` calls and status card trims, eliminated raw `"Checked app-ui: Captured app..."` and contradictory `"Done / Skipped"` summaries, and ensured verified completion reports speak reliably on desktop and phone voice calls even in terse mode.

## [4.9.0] - 2026-12-26

Let your CLIs keep writing to each other through a long session, without waiting for you after a set number of messages.

### Added

- **Unlimited messages between CLIs.** **Settings → Agents together → Messages before you step in** has a new choice after 4, 8, 12 and 20: **Unlimited**. CLIs then keep writing to each other through a long session without waiting for you after a set number of messages. It works at once for CLIs that are running, sends what only the old limit was holding, and stays on after a restart. It also covers questions and reports to Viby and its **Auto-reply**. Every message can use more of your plan or API credit, also while you're away, so 8 stays the default and your own choice is kept. The first message between two workspaces, handed-out tasks, review rounds, approval prompts and **Stop** work as before. Viby can change the setting too (`agentTalk.maxMessages`), and asks you before it allows more messages, unless you set it to **Never ask**.

## [4.8.2] - 2026-12-26

Arrange multiple terminals inside a single Code workspace side by side in equal vertical columns with one click, and remove the Codex 0.180 startup deprecation warning for reasoning effort.

### Added

- **Show terminals in one row.** When a single workspace in **Code** has two or more terminal panes open, a new toolbar button beside **Tile terminals** arranges every open pane side by side in equal-width vertical columns while keeping keyboard order, focus, live sessions and scrollback intact, and saves the layout. With three or four panes, switch freely between **Tile terminals** (two rows) and **Show terminals in one row** (equal columns).

### Fixed

- **Codex `-c/--config is deprecated for model_reasoning_effort` warning.** On Codex CLI 0.180+, interactive sessions with a chosen reasoning effort now layer a VibeForge-managed `$CODEX_HOME/vibeforge-effort-<level>.config.toml` profile via `-p` (leaving your `config.toml` untouched, honoring `CODEX_HOME` and Omarchy's multi-account home, and preserving any custom `-p`/`--profile` flag), while `codex exec` runs (Viby planning, RambleVibes distillation and web search) use the dedicated `--effort` and `--web-search` flags. Older Codex installs fall back to `-c` automatically.

## [4.8.1] - 2026-12-26

Faster startup, smoother terminals and huge run previews, incremental background scanners, batched file restores and Git checks, and a smaller initial UI bundle.

### Changed

- **Performance across startup, terminals, background scanners, boards and the UI.** Overlapping login-shell `PATH` discovery with startup lock checks, deferring system-auth probing when App Lock is off, lazy-loading browser favicons, and faster brand icon encoding reduce cold-start latency. Terminal secret scrubbing now takes a fast path on clean ANSI streams, the PTY host skips steady-state `/proc/<tpgid>/cwd` lookups when the foreground command has not changed, file-link resolution runs asynchronously with a shared LRU cache and hover coalescing, `ReplayTerminal` reuses its XTerm instance across runs, and `RunOverview` uses boundary-safe tail slicing before secret masking. OpenCode reply queries filter `session_part` rows in SQL instead of full-table scans, `UsageScanner` tracks incremental SQLite cursors for Antigravity and OpenCode databases, `SwarmWatch` runs only while ZERG MODE has live terminals, `TaskDesk`/`RoutineDesk`/`ChatDesk`/`WorkspaceList` batch and index lookups instead of O(N²) scans, workspace Git summaries cache immutable HEAD commit timestamps and skip non-git folders via shared ancestor discovery, Home Git activity deduplicates shared repositories/worktrees and scans repos concurrently, run snapshot restores parallelize file hashing and batch blob reads via `git cat-file --batch`, `AuditLog` caches line counts, `BrowserStore` memoizes scrubbed entries, `OrchestratorDesk` stat-caches records, memory, proactive state, and `PATH` probes while coalescing mid-turn conversation saves, companion JSON gzip runs off the event loop, `QueryCache` structurally shares unchanged subtrees across IPC refetches, and heavy views and overlays (`Orchestrator`, `Browser`, `RunDetail`, Code side panels and dialogs, `Tour`, `Switcher`, `Update`, `Shortcuts`, `WhichOne`, `Lockdown`) are code-split out of the initial renderer bundle and preloaded while idle.

## [4.8.0] - 2026-12-25

The built-in Browser gets the everyday things you expect: site icons that load behind a sign-in, a right-click menu, dictation into pages, and controls for the video playing behind your work.

### Added

- **Right-click menu on pages**, in the Browser and in Code's side browser. On a link: **Open link in new tab**, open it and go to it, open it in your other browser, copy its address or save it. Images, selected text (**Search DuckDuckGo for “…”**), text fields, videos and the page itself have their own items, down to **Inspect**. A middle click or <kbd>Ctrl</kbd>+click on a link opens it in a background tab.
- **Dictate into web pages.** The dictate key, and the middle mouse button if you picked it in **Settings → Voice**, now work with a page in front: YouTube's search box, Google, a comment field, or the Browser's own address bar. The words go to the field under the pointer or the one you're typing in, and wait for you to press Enter. Password fields are never filled. Over a link the middle button still opens it in a new tab.
- **Controls for what is playing.** While a video or music plays in the Browser and you work in another view, a speaker shows on **Browser** in the rail, and right-clicking it can pause, mute or float the video in its own window (**Picture in picture**).
- **Tabs you can manage.** Reopen a closed tab (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd>), move tabs by dragging or with <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>PgUp</kbd>/<kbd>PgDn</kbd>, close the others or those to the right, and jump to one by its place with <kbd>Alt</kbd>+<kbd>1</kbd>…<kbd>9</kbd>. Restored tabs load when you open them. Tabs unused for two hours go to sleep to free memory, except pinned ones, ones playing, and ones with text you typed. You can turn that off in the Browser's **⋯** menu.
- **A better address bar and new tab page.** Suggestions come from your open tabs, bookmarks and history on this computer, and nothing you type is sent anywhere until you press Enter. Pick DuckDuckGo, Google or Startpage. The new tab page shows bookmarks, most visited sites and recent history with their icons.
- **Pages can ask.** A blocked pop-up, a link to another app, a page with unsaved changes and a site that wants a name and password each show a bar with the choice, instead of nothing happening. Sign-in windows that sites open now work with the page that opened them.
- **More browser basics:** zoom is remembered per site, downloads can be paused and picked up again, <kbd>Ctrl</kbd>+<kbd>P</kbd> prints, <kbd>F12</kbd> opens the developer tools, and pages that don't load say why in plain words.
- **Viby can do more in the Browser:** reopen a closed tab, play or pause, mute, and picture in picture.

### Changed

- **Sign-ins last over a restart.** Some sites end your sign-in when the browser closes. VibeForge now keeps those for up to 14 days. Turn off **Stay signed in after a restart** in the **⋯** menu for the old behavior. It is never done in Ephemeral mode.
- Web pages see VibeForge as plain Chromium, without the app's name in the browser details sites receive.

### Fixed

- **Missing site icons.** A site that only gives its icon to people who are signed in showed a placeholder, and icons could vanish when a page reloaded. Icons are now read with the page's own sign-in, kept between restarts, and tried again when one fails.
- **The page went black while you dictated or asked Viby something.** The listening bar and Viby's panel now sit beside the page or over the toolbar, and the page stays live, in the Browser and in Code's side browser.

## [4.7.1] - 2026-12-25

Reliable multi-step Viby UI execution with automatic stale-element recovery, rock-solid follow-up synthesis, upfront Watch planner readiness, hardened cutoff parsing, and clean memory bullets.

### Fixed

- **Viby follow-up reliability, multi-step UI execution, direct answers, Watch planner UX, cutoff parsing, and memory bullets.** Intermediate read/inspect/command steps (including read-only shell commands with `2>/dev/null`, `2>&1`, or all-read `||` fallbacks) now continue reliably into the synthesis turn, recover from mid-loop planner session resets and empty replies, and explain clearly what ran and why it stopped if a follow-up fails or times out. Auto-runnable computer-use batches now execute inside Viby's multi-step turn loop (up to 16 rounds and 4 automatic recoveries) so stale element IDs (`No captured element matched id:N`) or mid-batch screen transitions immediately take a fresh screenshot, preserve completed steps, and carry the rest of the task through to completion while keeping `wait` steps promptly interruptible and preferring live `label:` / native VibeForge steps. Direct questions retry if the planner returns an empty `say` and never post silent blank replies; terse mode no longer suppresses answers, error explanations, or blockers. Multi-step partial failures now report both what succeeded and what failed in plain language (including in voice calls), and raw command chips show concise human-readable labels with result tooltips. Watch planner readiness (including `~/.codex/AGENTS.md` detection and eligible alternatives) is now surfaced proactively to Viby, in **Keep watch**, and beside failed Watch steps with one-click switching; relative/local Watch cutoffs such as `"until 8pm"`, `"for 4 hours"`, `"until 8pm local"`, and explicit `UTC±N` offsets parse cleanly and are editable directly on the confirmation card; and appending bulleted lines to `viby.md` normalizes leading markers so duplicate `- - ` bullets are never written.

## [4.7.0] - 2026-12-25

Smart terminal links with a right-click browser and file picker plus Code's Quick Preview, alongside a streamlined, more reliable Viby with unified Watch & Proactive calls.

### Added

- **Smart terminal links, right-click browser picker, and side-panel Quick Preview.** Right-clicking any URL in a terminal opens a clean context menu to choose between **Code side browser**, **VibeForge Browser** (active or background tab), **System browser**, or **Copy link** without accidentally opening the link. Local dev URLs (`localhost`, `127.0.0.1`, `*.local`) default to Code's side browser while external web links default to your system browser (both configurable in **Settings → Defaults**, along with an optional **Require Ctrl+Click** click guard and a one-click **Open in VibeForge Browser** button in the side browser toolbar).
- **Clickable OSC 8 `file://` links, verified file/media paths, and Code's Preview tab.** Terminals now recognize OSC 8 `file://` hyperlinks (including titled Markdown citations from Codex and other CLIs) and verified file/media paths on disk (`README.md`, `clip.mp4`, `song.wav`, `src/app.ts:42`), opening Markdown, images, audio, video, and text in Code's new **Preview** side tab (or in your OS default app / file manager via Settings or right-click **Show in file manager** / **Reveal in Files panel**). Executable scripts and binaries reveal in your file manager on click instead of running, and Protected Paths are enforced across `app.openPath`, `app.showInFolder`, and Quick Preview.
- **Unified Keep watch & Proactive calls hub and calmer Viby header.** **Keep watch** and **Proactive calls** now share a single tabbed modal from **Keep watch** (and the active watch strip), while secondary tools (**Proactive calls**, **Reminders**, **RambleVibes**, **Viby memory**, **Remote**, **New conversation**, and **Viby settings**) consolidate cleanly into a **More** (`⋯`) menu when idle so pills appear in the header only when active. Agent updates containing localhost URLs also show one-click **Open in side browser** and **Open in Browser** chips.

### Fixed

- **Viby reliability and follow-through.** Fixed polite imperatives (`"Can we open Chrome?"`, `"Could we start Codex in Garden?"`) and mixed question-plus-action prompts being blocked as discussion-only or information-only; expanded natural explicit Go confirmations (`"yes, go ahead"`, `"go ahead and run it"`, `"yes, open it"`) without weakening reading/safety guards; bypassed 0 ms regex reflexes for conversational or multi-sentence turns; versioned Viby's prompt rules (`VIBY_RULES_VERSION`) and hashed rules into warm Claude session keys so resumed threads never run against stale instructions; added live state deltas for Watch, Proactive calls, and RambleVibes; stopped passive desktop window lists and routine finished announcements from tainting later turns as `untrackedRead`; removed the silent Claude `haiku` downgrade during voice calls so your chosen model stays active; honored **Allow full Viby self-control** without spurious approval stalls on user-named non-destructive steps; held early TTS drafts until guard checks pass; and automatically opened loopback preview URLs in VibeForge Browser when a linked CLI asks Viby to open a local preview (outside Ask-for-everything mode), preventing `"Waits for Viby"` stalls.

## [4.6.1] - 2026-12-23

### Fixed

- **Proactive voice calls no longer false-alarm on CLIs working in the background or mentioning words like "confirm" or "permission" in scrollback.** Quiet terminal checks now consult VibeForge's live CLI state (`Doings`, open input box detection, and background task counts) and require a real interactive prompt on screen before raising a decision or approval call.
- **Proactive call card stays compact and discrete in the top-right corner**, including while the microphone is open (fixing a CSS class collision with `.listening` and an undefined `--good` token that moved the card across the bottom centre with a white border), and clears cleanly if the underlying call ends.

## [4.6.0] - 2026-12-23

Let Viby speak up when your watched agents genuinely need you — approvals, blockers, decisions, or verified milestones you describe in plain English — while staying off by default, keeping the microphone closed until you accept, and never stealing keyboard focus.

### Added

- **Proactive voice calling with Watch.** Optional spoken alerts integrated directly with **Keep watch** and Viby's **Proactive calls** popover (`Settings → Viby → Proactive voice calls`). Starts **Off** by default for both new and existing users, with three modes: **Off**, **Important** (genuine approvals, decisions and blockers), and **Custom** (selected events plus reusable or per-watch natural-language conditions such as *"Watch these agents and only call me if they need approval or the playable build is ready"* with live interpreted, editable condition chips).
- **Interruption management and verification.** Distinguishes real blockers from ordinary waiting, background commands, retries and stale prompts; deduplicates and groups simultaneous events across workspaces; supports overnight quiet hours, configurable cooldowns, snooze (per rule or global), dismissal, missed-call history, live revalidation before speaking, and verified milestone evidence before announcing completion. Pending or active proactive calls cancel immediately when Watch stops, mode switches Off, or the app/screen locks, and gracefully fall back to ordinary desktop notifications when voice output is unavailable.
- **Privacy-first microphone and approval controls.** Proactive announcements never steal focus, never switch workspaces, and keep the microphone closed by default with a clear **Mic closed** / **Mic open** indicator and accessible **Accept & talk**, **Decline**, **Snooze**, **Open**, and **End** controls. Automatic post-announcement listening is a separate explicit opt-in gated by Step-Up Auth (user-only — Viby can never enable it) that closes automatically on silence and never infers consent from silence or background speech. Approvals stay bound to the live request they were raised for, **Emergency Lockdown** resets proactive voice off, and wake words, persistent microphone monitoring and continuous transcription are excluded entirely.
- **Safe test call and Viby controls.** Added a **Test proactive call** button in **Settings → Viby** and Viby's **Proactive calls** popover to verify spoken announcements safely without opening the microphone or modifying watches, plus Viby settings parity for `viby.proactiveVoice`, `viby.proactiveEvents`, `viby.proactiveConditions`, `viby.quietHours*`, `viby.proactiveCooldown` and `viby.proactiveSnoozeMinutes`, full seven-language localization, and an updated in-app tour.

## [4.5.1] - 2026-12-23

Select and copy any part of Viby's chat transcript directly — multiline prompts, formatted replies, inline and fenced code, and agent updates — in both the full Viby view and the floating panel.

### Fixed

- **Viby chat transcript text is now selectable and copyable.** Enabled text selection across `.orch-turns` in both the full **Viby** view and the floating `Ctrl+Shift+O` panel while keeping buttons, avatars, chips, and reaction rows out of drags; added standard copy shortcut handling (`Ctrl+C`, `Cmd+C`, `Ctrl+Shift+C`, `Ctrl+Insert`) and a right-click **Copy** context menu scoped to transcript selections without affecting message formatting, scrolling, composer input, or terminal shortcuts.

## [4.5.0] - 2026-12-23

Operate your whole Omarchy machine faster by voice: Viby can run headless local commands, move an external terminal session into a workspace in one step, summarize finished CLIs in plain language, and stay on task when you talk mid-turn — plus reliable Enter after typing in Ghostty and HTML fullscreen in Browser.

### Added

- **One-step external session move (`adopt`).** Viby can locate a coding CLI running in an external terminal (via `inspect` `external-sessions` or `adopt`), resolve its session ID across Codex, Claude, OpenCode, Copilot, Antigravity, Grok, Muse, Kimi, and Crush, quit it cleanly and verify exit, then resume it inside the chosen VibeForge workspace.
- **Headless machine commands (`command`) in Viby.** Viby can run local commands headlessly from any folder (home by default) and receive trimmed, secret-scrubbed output and exit codes in the same turn, with timeouts, stop controls, background job completion reports, interactive password/input detection (`terminal=true` suggestion), Protected Paths and Strict Offline checks, risk classification, and a toggle in **Settings → Viby**.
- **Automatic plain-language reports for finished CLIs.** When a coding CLI that Viby started or messaged finishes a turn for the person, Viby posts a short answer covering the result, decisions needed, and failures/unchecked items in the Viby panel (and speaks it on a call), keeping a link to the full reply and avoiding repeats or agent-to-agent chatter.

### Fixed

- **HTML fullscreen in the built-in Browser view.** Allowed the `fullscreen` permission on `persist:browser`, handled `enter-html-full-screen` / `leave-html-full-screen` so videos fill the VibeForge window (entering and restoring window fullscreen as needed), kept fullscreen active beneath non-modal floating bars such as the voice call bar or toasts, and exited cleanly on `Escape`, `hide()`, tab switches, crashes, and chrome shortcuts.
- **Viby `focus-window` routing and unsupported-action errors.** Desktop window and workspace actions (including `focus-window`) now always route to the `desktop` surface when no explicit `surface=` option is given — even when targeting `vibeforge` or `browser` — and unsupported actions now name both the action and the surface.
- **Enter reliability after typing in Ghostty / Kitty-protocol TUIs.** Fixed the Hyprland + fcitx5 post-`wtype` virtual-keymap bug where `send_key_state("Return")` returned `key not found` and the fallback silently sent unmapped `code:36` (`NoSymbol`), so `Return`/`BackSpace`/`Tab`/`Escape` and dirty-keymap presses now fall through to `uinput` (restoring the real keyboard keymap) or `wtype`, including when targeting an already-focused window; also added `wtype -d 12`, post-`wtype` settle, `hyprKeyToWindow` hold time, `submit=true` delay before `Return`, tightened watch polling, and documented `submit=true`/`clear=true` and preferring `Return` over `KP_Enter` or `Ctrl+m`.
- **Voice barge-in mid-task.** Speech during a running Viby task no longer cancels it on raw VAD alone: backchannels are ignored, follow-ups steer or queue into the active task, and only explicit stops or corrections interrupt immediately.
- **Faster desktop execution and safer fallbacks.** Added `if=unchanged` and `if=failed` conditional step options (hard stops never trigger fallbacks), skipped redundant watch captures and post-action settle sleeps when screen change is already confirmed, surfaced `"Nothing in it changed on screen"` results, and updated Viby's rules to try safe non-destructive alternatives before asking the person.

## [4.4.0] - 2026-12-22

Leave your CLIs working and go to bed: Viby can keep watch over them until a time you choose. Questions stay open until they are answered, and every pane says who waits for whom.

### Added

- **Viby can keep watch while you're away.** Choose **Keep watch** in Viby, say what should get done, tick the CLIs and pick a time. Viby is woken when one of them finishes, asks something, gets stuck or waits for another, and helps it on with a message or an answer. Merging, pushing, throwing work away, approval prompts and starting more CLIs wait for you, unless you allow them when you start the watch. The strip in Viby shows what waits for you, **Stop** ends the watch at once, and you get a short report at the end. It goes on after a restart.
- **A watch costs only what it needs.** Looking calls no model. Viby is woken only when something happens, at most 10 times an hour. **Settings → Viby → On watch** changes that number, and which CLI, model and effort think on a watch.
- **Ask Viby for a watch.** "Keep watch until 7, the search page should be done", "make it 9", "they may push" or "stop the watch". Letting Viby do more on a watch always waits for **Go**, even with **Never ask**.
- **One message to several CLIs.** "Tell Claude and Codex to use the new API" goes to both. Add "when they're done" and it waits until each turn is over.
- **Change or take back a message that still waits.** Ask Viby. That works for messages from you and from Viby. What a CLI wrote stays as it is.
- **CLIs look at their inbox during long work.** VibeForge's instructions for them now say so.
- **The watch on your phone.** Viby's page shows until when it goes and what waits for you, and has **Stop**.
- **Questions to Viby stay open until they are answered.** `vibeforge viby ask` used to give up after 2 to 9 minutes, and the question was closed. Now the CLI carries on, and the answer from you or Viby reaches it later as a message, also in the middle of its turn. Questions outlive a new conversation and a restart. If VibeForge closed in between, the CLI has your answer once you continue its session.
- **See who is waiting on whom.** A pane's title bar says when its CLI waits for another one, when another one waits for it, when commands it started still run, and when nothing new has come of its turn for 20 minutes. Click it to go to the other pane. Viby, Home, the phone and `vibeforge who` say the same.
- **CLIs that wait for each other in a circle are pointed out.** None of them would go on by itself, so their panes say so in amber.

### Changed

- **Viby answers CLIs from what is really going on.** For a draft or an automatic reply it can look at the other CLIs on the project, their messages, the files and the Git history. It only looks. Secrets and protected files stay out.
- **What is yours to decide stays with you.** With **Auto-reply** on, Viby leaves questions about merging, pushing, publishing, deleting, spending or asking for leave to you, and the card says what you have to decide.
- **Fewer false alarms.** A CLI that waits for another one's answer is no longer announced as waiting for you. One that left commands running says so.
- **You can answer a CLI's question on the phone**, and a card says when an answer got lost or never went in.

### Fixed

- **No error in the log when VibeForge closes while a helper's task report is being put together.** The report had nobody to go to any more.

## [4.3.0] - 2026-12-22

CLIs that work together no longer hold each other up: a question reaches a busy CLI while it works, and messages wait safely in line, also through a restart. With it come small fixes found while filming 4.2.0.

### Added

- **Messages reach a busy CLI while it works.** A question, an answer or a blocker from another CLI, and what you send through Viby, now goes in at the CLI's next step without interrupting its turn. Before, it waited until the whole turn was over, which could take hours. This works with Claude Code, Codex and Antigravity CLI. Plain news still waits until the CLI is free, and other CLIs work as before.
- **Messages wait in line and survive a restart.** Each one is saved until a day after it is settled. After a restart it waits until you continue the session it is for. What has piled up goes in together, oldest first, and says how old it is.
- **See the messages that wait, and send them or take them back.** Click the count on a pane's title bar. Messages that need your word, such as the first one between two workspaces or one past the message limit, wait there with **Send** and **Withdraw** instead of sitting in the CLI's prompt.
- **`vibeforge inbox` for CLIs.** A CLI can read what waits for it in the middle of a long turn, see what became of its own messages, and change or take back one that hasn't gone in. `vibeforge tell` also takes `--ask`, `--blocker`, `--update`, `--re` and `--replace`.

### Changed

- **VibeForge checks before it types a message.** For Claude Code, Codex and Antigravity CLI it types only into an empty input box, and presses Enter only when the message is what's in it. Nothing goes into an approval prompt, a menu, a half-written draft or a conversation that is being compacted. If nothing shows that a message arrived, the sender is told and it isn't typed again.
- **Whoever asked hears when no answer comes.** That is when the other CLI closed, went quiet or never got the question.

### Fixed

- **Answers from Codex and Antigravity CLI come back again.** VibeForge couldn't read the logs of current Codex versions, and didn't read Antigravity CLI's at all.
- **Home's Resume button names the workspace you opened last.** It could go on naming the one before until VibeForge was reloaded.
- **Tabs in Browser show their page's icon.** They always showed the globe. The icon is read by Browser itself, without cookies, and keeps to the same limits as the page, such as Strict Offline Mode.
- **Load in box puts a RambleVibes prompt in Viby's box right away.** The box stayed empty until you left Viby and came back. Words you had already typed stay above it.
- **The Orchestrator panel is readable everywhere.** In **Code** the terminal showed through it, and in Viby's plan card and beside **Files** its edge was cut off. Its button shows the whole choice.
- **Starting a CLI in a new terminal's place ends that terminal.** Started with Orchestrator, with Local or from **Start with agent…**, it left the empty shell running with no pane. One you have used, also from the phone or through Viby, is kept, and the CLI opens beside it.
- **The Update window gives the newest notes their room.** With many releases in between they shrank to one line. Skipped releases say what they were about instead of a single word, and code inside bold text no longer shows its backticks.
- **The listening bar says where your words go.** The name was cut to a few letters. Its hint now names the **Done** button beside it.
- **The rail shows every view on a window about 860 pixels high**, and longer labels such as *Historique* are no longer cut.
- **Narrow terminals keep a readable title** in a 2×2 grid: what doesn't fit goes instead of being cut to a few letters.
- **Tasks.** A card under Review no longer grows an empty line at the bottom.
- **Reminders** start with a capital letter, and a long step stays inside Viby's plan card.
- **RambleVibes on the phone.** The bar says **Transcribing…** while a recording is being transcribed, a card no longer turns orange while it is distilled, and one CLI that hangs over its list of models no longer holds up the others.

## [4.2.0] - 2026-12-21

A minor release unifying saved agents directly inside the **Code** panel, fixing Antigravity **Orchestrator mode** planner and executor effort selection at launch, and hardening Phone **Remote screen** with easier-to-find buttons.

### Added

- **Run saved agents right inside Code.** Every saved agent can now launch directly in a **Code** pane — gaining Zerg mode, agent-to-agent talk, tiling, side-by-side workspaces, Files & Browser dock, pre-launch options (CLI override, model, effort, mode, Antigravity Orchestrator, Swarm), review copies, and cut-off session recovery.
  - **Code empty state:** direct one-click buttons for every saved agent allowed in the workspace (right-click for options), a **Start with agent…** button, and right-clicking any CLI button to start a saved agent on that CLI.
  - **Everywhere in Code:** **Start with agent…** in the toolbar, workspace right-click/`⋯` menu, and fresh-shell hint bar.
  - **Shared launch dialog:** choose an agent, workspace (including unadded agent folders), explicit folder-access consent for disallowed folders, already-running jump guard, **In place** or **New review copy**, optional opening message, and launch options.
  - **Agents panel:** opens on **Brief** with a primary **Open in Code** button (plus **Jump to Code** when live). Live Code sessions appear at the top of **Runs** with one-click jumps to Code. Older agent chats remain readable on a trailing **Chats** tab only when an agent has existing chats.
  - **Phone & Viby parity:** agents launched from the phone companion open in Code instead of a standalone chat, and Viby prefers `start` in Code for saved-agent project work.
- **Easier-to-find Remote screen buttons on mobile.** Added a labeled **Remote screen** button on **Home**, a **Screen** chip button on **Desk**'s header, and a visible icon+label **Screen** button in **Viby**'s composer bar (driven immediately by `/api/desk`).

### Fixed

- **Antigravity Orchestrator planner & executor effort at launch.** Fixed `asPlan()` in Viby silently dropping `cliMode`, `plannerModel`, `plannerEffort`, `executorModel`, and `executorEffort`, added snake_case normalization in plan repair, applied generic `effort` to both roles on `agy-orchestrator`, stripped conflicting Via Lattea `--model`/`--effort` flags, matched `agy models` display labels during post-launch verification, raised verification timeout to 12 seconds with one retry, and surfaced explicit warnings when a CLI still reports a mismatched model or effort instead of silently falling back.
- **Phone Remote screen connection hardening.** Added explicit handshake and first-frame timeouts, a clean reconnect flow with **Try again**, `GET /api/screen` probing on `1006` socket drops so locked/unpaired/off states report their exact reason instead of hanging on *"Connecting to screen…"*, 30-second ticket TTL, trimmed `Upgrade` header parsing, and clear logs for unavailable tickets and refused upgrades.
- **Claude `allowVibeforge` flags for saved agents in Code.** Fixed `instructionArgs` and `ServiceCore.launch` dropping Claude Code's `--allowedTools` `Bash(vibeforge ...)` flags when launching a saved agent with agent talk enabled, and passed `leadNote` when running on the lead CLI.
- **Folder permission enforcement and pane identity in Code.** Enforced `cwdAllowed` directly inside `WorkspaceDesk.startEngine`, carried `agentId` and launch options in saved pane layouts so pane headers show the agent's avatar and name and survive Restart/Continue, and added the empty-prompt fallback (`"Read this, then wait for my first instruction."`).

## [4.1.2] - 2026-12-21

A patch release restoring the mobile companion PWA's full-screen centered **Home** landing screen and edge-to-edge fullscreen display mode.

### Added

- **Full-screen Home landing screen on mobile companion.** Paired phones open onto a centered full-screen landing page featuring a larger VibeForge wordmark, mobile companion subtitle, active computer switcher, a prominent **Enter** button into the 4-tab workspace (**Desk**, **Viby**, **RambleVibes**, **Settings**), and quick actions for **RambleVibes**, **How it works**, and **Settings**.

### Changed

- **Edge-to-edge fullscreen PWA display restored.** Set `display: "fullscreen"` (with `standalone` fallback) in `companion/manifest.webmanifest` so the companion fills the entire phone screen without leaving the status bar visible.
- **VibeForge logo returns Home.** Separated **Settings** into its own `"settings"` view on the bottom tab bar and wired the top-left VibeForge logo on **Desk** to return to the full-screen **Home** landing screen.

## [4.1.1] - 2026-12-21

A patch release fixing vertical scrolling across all mobile companion panels, ensuring cached PWA boots auto-reload reliably after desktop updates, and adding a manual **Reload app** button in companion Settings.

### Added

- **Manual Reload app button in Mobile Companion Settings.** Shows the phone interface's bundled version (`v4.1.1`) and adds a **Reload app** button under **Settings → About** across all seven languages. Probes the origin computer first so tapping while offline preserves the cached offline **RambleVibes** app shell, and when online updates the service worker and fetches the newest interface without losing pairing.

### Fixed

- **Scrolling across all mobile companion panels.** Lowered the specificity of `#app > section > * { flex: none }` via `:where(...)` in `companion/app.css` and set `flex: 1 1 0` with touch momentum scrolling on `.desk-scroll`, `.orch-turns`, `.ramble-body`, `.settings-scroll`, `.screen-wrap`, and `.sheet-body` — fixing the regression in `4.1.0` where the ID-scoped rule overrode `flex: 1` and locked scrolling on **Desk**, **Viby**, **RambleVibes**, **Settings**, and **Session**. Also fixed vertical centering on short screens in the pairing view so top fields stay reachable when the keyboard opens.
- **Reliable auto-reload from cached PWA boots.** Embeds the client version (`CLIENT_VERSION`) inside `companion/js/api.js` and adds a `force-live` service-worker reset plus `cache: "no-store"` live fetches in `companion/sw.js`, so phones that opened a cached copy while the computer was restarting still detect the newer desktop version on their first `/api/desk` poll and reload cleanly once idle.

## [4.1.0] - 2026-12-21

A minor release featuring a ground-up **Mobile Companion PWA** UI/UX overhaul and **RambleVibes**, a mobile-only offline voice and text capture studio that auto-processes ideas into agent-legible Viby inbox prompts once reconnected.

### Added

- **RambleVibes (mobile companion only).** Record offline voice rambles (16 kHz mono PCM stored locally in IndexedDB, up to 15 minutes each, with inline playback and WAV export) or jot text notes even when your phone has no internet and all computers are powered off. Open the **RambleVibes** sub-settings sheet to choose which signed-in CLI/company, model, and reasoning effort will distill your rambles, plus target computer, **Auto-process on reconnect** (on by default), and **Keep audio after sending** (off by default). When reconnected, queued rambles transcribe locally on your computer's speech engine (`whisper.cpp` / `sherpa-onnx`), get distilled in a read-only tools-off turn by your chosen CLI, split automatically into existing workspaces or new project ideas, and land in the new **RambleVibes** inbox inside **Viby** (desktop and mobile) — where nothing auto-starts until you edit, **Load in box**, **Send to Viby**, or delete (with Undo).
- **Persistent 4-tab mobile navigation bar** (**Desk**, **Viby**, **RambleVibes**, **Settings**) with live session dots, pending counts, offline service worker app-shell warm caching, and a standalone PWA display mode.

### Changed

- **Redesigned Mobile Companion PWA UI/UX.** Paired phones open directly onto **Desk** with a compact machine status pill, live working/waiting summary strip, collapsible plan limits, and spacious two-row workspace cards that never crush titles. Switches UI typography to Geist Variable (keeping JetBrains Mono strictly for terminals, branches, and codes), replaces blocking `window.confirm()` dialogs with mobile bottom-sheet confirmations, maximizes the **Session** terminal view with a floating jump-to-bottom control, streamlines **Viby** with a single-line header, full-width plan cards (removing negative-margin hacks), and a unified single-row composer dock fitting down to 320 px widths without wrapping.
- **Documentation, principles, website, and all seven languages updated** (`en`, `de`, `es`, `fr`, `pt`, `ja`, `zh`), including **Which one do I use?**.

### Security

- **RambleVibes** honors every VibeForge principle: zero cloud API keys, local speech transcription only, distillation via your own signed-in CLI (or loopback Local AI), secret scrubbing on transcripts and distilled prompts, idempotent deduplication, owner-only `0600` persistence under `~/.config/vibeforge/rambles/inbox.json`, and full App Lock (`423`), Read-Only Mode (`403`), Strict Offline, Streamer Mode, and audit logging parity. Added `media-src 'self' blob:` to the companion CSP solely for offline audio playback.

## [4.0.0] - 2026-12-21

A major release introducing a dedicated multi-tab **Browser** view as Viby's default browser surface, an optional Omarchy-style **Top rail** layout, and reworked pre-launch session configuration with saved-agent engine overrides and strict validation.

### Added

- **Dedicated Browser view on the rail.** A full, isolated multi-tab browser (`persist:browser` partition, separate from Code's per-workspace Browser Dock) with an address/search omnibox and autocomplete, back/forward/reload/stop, pin/mute/duplicate tabs, bookmarks, searchable history, find in page, per-tab zoom, download prompts with live progress and Protected Paths enforcement, DevTools toggle, open in system browser, and session restore across restarts (unless Ephemeral mode is on). Respects Streamer Mode, secret scrubbing, Localhost-Only, Strict Offline Mode, App Lock, rail order/hide, deep links, keyboard shortcuts, and all seven languages. Code's existing per-workspace Browser Dock stays unchanged for quick dev-server previews.
- **Optional Top rail layout.** Choose **Left** (default) or **Top** under **Settings → Appearance → Rail position** (or ask Viby via `rail.position`). Places the logo top-left, views running across the top, and Ask/Call, Cloud/Local, Live, Help, and Settings along the top right, Omarchy-style. Applies live without restart (preserving terminals, scrollback, and focus), adapts cleanly to narrow windows, light/dark themes, all seven languages, popovers, overlays, and both guided tours, and persists across restarts.
- **Full pre-launch CLI configuration and saved-agent engine overrides in Viby.** Viby `start`, `task`, `routine`, and `chat` steps now accept full pre-launch options before the first prompt — including Antigravity Orchestrator's separate `plannerModel` + `plannerEffort` and `executorModel` + `executorEffort` (e.g. `gemini-4-neon xhigh` plans, `gemini-helium xhigh` executes) and per-CLI `cliMode` (`agy`, `claude`). Saved agents can now be launched on an explicitly chosen engine while keeping their brief, skills, and memory injected. Live CLI launch capabilities are exposed in Viby's prompt and `inspect settings`.

### Changed

- **Viby now uses the dedicated Browser view by default** for `browser` actions, `browser-open`, `browser-cmd` (`new-tab`, `close-tab`, `zoom-in`, `zoom-out`, `zoom-reset`), `browser-ui` inspection, and computer-use clicks/typing. Explicit `preview`/`dock` targets still route to Code's per-workspace Browser Dock for backward compatibility.
- **Invalid engine, model, effort, mode, or orchestrator combinations now fail with a clear error** instead of silently falling back to another engine or model.
- **In-app guidance, docs, website, and translations updated** across all seven languages (`en`, `de`, `es`, `fr`, `ja`, `pt`, `zh`), including **Which one do I use?**, the full tour (new Browser step), and the shortcuts sheet.

### Security

- The dedicated **Browser** view runs sandboxed with `contextIsolation: true`, `nodeIntegration: false`, strict permission/device/display handlers, safe `window.open` (new tab only for allowed `http(s)` URLs), `will-navigate`/`will-redirect` and subresource policy enforcement, Protected Paths download blocking with audit logging, and immediate hiding under App Lock.

## [3.45.0] - 2026-12-20

### Added

- **Opt-in full Viby self-control.** A new switch in **Settings → Viby**, **Allow full Viby self-control**, is off by default and requires your Step-Up passcode when Step-Up Auth is on. Turning it on lets Viby edit its own settings (including switching its planner to Antigravity), change **Computer use** switches and preferences, update **Security & privacy** settings (passcodes, pairing tokens, keyring secrets and audit deletion stay user-only), change **Remote screen**, and click or type anywhere in VibeForge's own window. Security posture reports high risk while it is on, and **Emergency Lockdown** resets it back to off. Viby can turn it off for you, never on.
- **Antigravity Orchestrator mode (Planner + Executor).** Configure separate **Planner** (model and effort) and **Executor** (model and effort) roles for Antigravity CLI 1.5.32 (`gemini-pro-orchestrator-neon` / `gemini-pro-orchestrator`, passing flat `--settings` without conflicting `--effort` flags). Available on saved **Agents**, manual launches in **Code** and **Chat**, and inside **Viby** (including pre-launch editing on the approval card).
- **Skydive-style Omarchy computer use.** Adds persistent Wayland virtual pointer pooling, spatial diff feedback (`Something in it changed on screen. (N% in x1,y1–x2,y2)`), desktop OCR `[#N]` element indexing (`id:N`), full-resolution region `zoom` with coordinate remapping, `switch-workspace`, `wait-for` (`change`, `label:`, `window:`), `scroll` with `until=label:`, fast `wl-copy` auto-paste with clipboard restore (using `Ctrl+Shift+V` in terminals and `Ctrl+V` elsewhere), **Action pace** (`Fastest`, `Balanced`, `Careful`), **Pause when you move the mouse** (stops immediately on >35 px physical pointer movement), **Highlight actions on screen** (in-window non-blocking ring), global double-<kbd>Esc</kbd> stop with a floating status pill, local multimodal vision with JPEG media-type support, Browser Dock and VibeForge look-ahead capture, up to 10 inspect rounds, and one-shot autonomous recovery after transient computer-use failures.

### Changed

- **Viby's planner rules stay tighter and clearer** while documenting Antigravity Orchestrator options, Skydive computer-use actions and opt-in full self-control.
- **Text-only local models keep OCR labels** when falling back after rejecting a look-ahead or inspection screenshot, and never receive local disk paths in place of inline images.

### Fixed

- **Autonomous recovery re-evaluates the recovered plan** on the next round instead of falling through to stale observation steps.
- **`scroll` with `until=label:` enforces the See grant** both for the current step and look-ahead validation.
- **Pairing code expiry stays user-only by default** unless **Allow full Viby self-control** is explicitly enabled.
- **Antigravity model discovery strips `\r` spinner frames** and accepts both tabs and multi-space column gaps.

## [3.44.0] - 2026-12-20

### Added

- **Pairing codes can expire.** A new switch in **Settings → Security & privacy**, **Pairing codes expire after 5 minutes**, is off by default. When it's on, a new phone or desktop can pair only within 5 minutes of the code being made, and **Settings → Phone & remote** counts the time down. **Pair another device** gives the same code 5 more minutes without signing anyone out. Devices already paired stay paired. With Step-Up Auth on, turning it off asks for your passcode.

### Changed

- **Typed commands sent with Enter, Ctrl+C, and answers to a CLI's approval prompt wait for Go.** Typed text that would run as a command is checked like one. Keys and text for a game, OBS or another window without a terminal, and for the Browser Dock, still go at once.
- **"Mhm", "okay" or "sounds good" no longer approve a risky plan.** They still run a plan that only looks; for anything risky, say "go" or press Go.
- **What Viby read on a page or screen keeps counting for the whole conversation**, so text it read can't later be typed or sent as if you'd said it.
- **Starting a task another CLI handed out, or a start prompt beginning with / or !, waits for Go.**

### Fixed

- **Viby's computer use can't press VibeForge's own controls**: Settings, Apply and Discard, confirmations, terminals and its own box. Before, a planner could click Never ask in Settings without asking, under Ask only for risky actions. Now such a step waits for Go and is refused even then, in every approval level.
- **Stop now ends a plan that's being carried out**, skipping the steps left.
- **A step chained after a CLI runs only if that CLI finished cleanly**; one that crashed or was stopped skips the rest, and says why.
- **A step aimed at a desktop window names the window on its card**, and stops if that window has gone or another came to the front. A short name must match a whole word: "obs" no longer means a page called "Jobs at Acme".
- **A folder counts as a git project for a copy only once it has a commit**; a step that can't make its copy stops instead of working in the folder.
- **Apply never deletes or moves your uncommitted work.** When a copy renamed a folder, or put a folder where you had a file, Apply used to remove your unsaved changes there and still say they were kept. Now it leaves your file where it is and names it, and the copy stays.
- **Applying only some files carries edits into files you renamed** since the copy started, instead of dropping them.
- **A file you save while Apply runs is left as you saved it.** Apply checks each file right before writing it; one that changed is named and the copy stays.
- **Apply and Put files back write each file whole or not at all**, so a crash or a full disk can't leave half a file.
- **Bringing a copy's work in by fast-forward never overwrites a file git ignores.**
- **A file name that isn't valid text is left alone and named** instead of being written under a different name.
- **VibeForge no longer forgets your own worktrees on a drive that's unplugged.** It only tidies registrations inside its own folders.
- **Undo after Discard keeps the old copy's files** when the task or routine has run again since, beside the new copy, and says where.
- **A copy stays when it holds files that copy setup brought along and the agent then edited**, so that work isn't thrown away.
- **Apply and Discard can't run at the same time as each other, or while the CLI is still starting.**
- **Routines no longer run twice, or come back after being paused or deleted** while a check was underway. Pressing Run now twice starts one run.
- **If routine-state.json or Sync's state.json can't be read, VibeForge says so and saves nothing over it**, instead of treating it as empty and losing every routine's history.
- **Sync no longer carries git settings that could send git to another folder.** A synced repository that has one is still synced, but VibeForge runs no git in it and says so.
- **An agent's folders keep the order you gave them** through Sync.
- **Saving keeps settings from a newer VibeForge** in engines.json, chats, reactions and reminders.
- **Viby never deletes a saved conversation it can't read** when it trims old ones.
- **Strict Offline turns the phone page off completely**: nothing listens, Remote screen and phone calls end, and Settings → Phone & remote says so. It used to keep answering on the network.
- **You get a notification when a new phone or desktop pairs.** At most 20 stay paired; the oldest is signed out first.
- **With Step-Up Auth on, the passcode is also asked** before Streamer Mode, a Browser Dock guard or hiding notifications while locked is turned off, or the control socket is opened up again.
- **Streamer Mode also covers desktop notifications and the tray menu**, hiding secrets, paths, tailnet names and private addresses there.
- **Secret scrubbing finds secrets that have terminal colour codes inside them.**
- **Viby's web access refuses local addresses in every IPv6 spelling**, and a redirect from your SearXNG to another local address. Local AI no longer follows redirects.
- **Phone pairing is harder to flood**, and a pairing request that sends its body too slowly is cut off.
- **Editing a routine, an agent or a skill saves only what you changed**, so a routine paused in the meantime stays paused when you save. An editor reopened with changes you never saved says so, with Save and Discard.
- **Deleting skills while one is open no longer brings it back** as a copy.
- **Streamer Mode also hides details on the Tasks page and board, in Run details, Viby's conversation, plan card and chips, copy notes, Apply messages and the Protected paths list.**
- **An Undo or a problem is no longer pushed off screen by a burst of notes.** Notes wait while you point at them or focus them, and screen readers hear each one once. Confirming something destructive starts on Cancel.
- **Controls in Settings, Agents, Ctrl+K and Remote have names for screen readers.** Numbers follow the app's language.
- **The Cloud/Local switch, Ctrl+K's Local and New conversation, call buttons, hiding a rail view, finishing the tour and Test notification say when they fail**, instead of doing nothing.
- **Run now is turned off while a routine is starting or running.**
- **Viby's Stop shows while a plan runs**, and a step on something kept off limits says so plainly.
- **The phone page never mixes old and new files after an update**, and the image remove button is bigger.
- **Routine schedules read naturally in Japanese**, such as 平日 09:00 for weekdays at 9, instead of a word-for-word rendering.
- **A run that was killed (out of memory, a crash) shows as failed**, with the failure sound and "ended by signal N", instead of as finished.
- **A terminal keeps the end of a long line when you make it narrower.** The line the cursor was on used to lose its end.
- **A pane opened just after its terminal ended shows its last output**, instead of an empty screen.
- **A copy's first prompt arrives in its CLI as one paste**, instead of line by line.
- **Dictation keeps what it heard when part of it can't be turned into text**, marks the gap with […] and offers Try again. The recording is kept in memory for an hour for that, never on disk.
- **Cancel works while speech is being turned into text**, and a microphone that stops partway finishes the dictation and says so.
- **Locking VibeForge stops a dictation that's being turned into text.** Reloading or a crash of the window no longer leaves the microphone recording.
- **Quitting waits for Remote screen to stop**, and the terminal host stops by itself when VibeForge is gone instead of running on.
- **Settings → Usage and activity says when plan limits are asked for**: at most every 3 minutes on its own, or every 20 seconds when you press Refresh.
- **`vibeforge --purge-app` removes only a VibeForge install.** It now needs the installer's mark, or a VibeForge source checkout, and asks first before removing a git checkout when run from a terminal.
- **The Arch package no longer depends on Node.js**; the ready-made build never needed it.
- **The Android widget opens the phone page only in its installed web app**, never in another app that claims the computer's address, and connects only over https. An address saved with plain http is refused with a note to type the computer's Tailscale name. (Needs a new widget release to reach phones.)

## [3.43.0] - 2026-12-19

### Changed

- **Dictation runs for up to 15 minutes instead of 3**, with the dictate key, a mic or the phone. A long recording is turned into text in pieces cut at your pauses, a minute at a time for Parakeet and half a minute for the other models. On 12.6 minutes of speech, Parakeet failed with an error when given it all at once, and needed 1.6 GB of memory in 1-minute pieces instead of 3.7 GB in 3-minute ones, with the same words. In the app, Parakeet turned those 12.6 minutes into text in 15 seconds.

### Fixed

- **Whisper and Moonshine no longer lose words in a long dictation.** They now get at most half a minute at once. Before, Whisper dropped words past its own 30-second window, and Moonshine wrote nonsense past about half a minute. On the 12.6-minute test, Whisper base.en's errors went from 31% in 3-minute pieces to 17%, and Moonshine's from more errors than there were words to 17%. A long silence in the middle of a dictation isn't sent to the model, which could make up words for it.
- **A dictation that reaches the limit finishes by itself.** It used to stop listening at 2:59 while the bar still said Listening, so anything said after that was lost without a word. Now the words said until then land in the box or terminal, and a note says the limit was reached.
- **The phone keeps a long recording small.** It converts the sound to 16 kHz as it records. Fifteen minutes takes under 30 MB, where three minutes used to take over 70 MB before sending.

## [3.42.0] - 2026-12-18

### Added

- **Viby looks at the window before its planner answers.** When you ask Viby to do something in a desktop window and **Settings → Computer use** lets it see the desktop, Viby takes a picture of the window you named, or of the one in front, and sends it with your request. The planner can act in its first answer instead of first taking a turn to look, which took about five seconds with Claude Code. On Hyprland, a window on another workspace is pictured without switching to it. Grok Build, Antigravity and Local AI get the text Viby read in the picture instead. The answer shows **Checked** and the window's name; choose it for the details.
- **Viby says what it saw after acting.** After a key, click or typing on the desktop on Hyprland, Viby compares the window just before and just after. Its result then ends with *“Something in it changed on screen.”* or *“Nothing in it changed on screen within half a second.”*, so “pressed” isn't mistaken for “it worked”. It says it can't tell for a window that keeps changing on its own, such as a game in motion. It also can't tell for a window on another workspace that showed no change: OBS and other Qt apps stop drawing there. Viby's planner is told to ask rather than repeat an action that changed nothing. The pictures stay in memory and are taken only where **See** is allowed. Super shortcuts and media keys act outside the window, so they aren't checked.

### Changed

- **A key Viby chose or text it wrote waits for Go after it has looked.** Now that the planner sees the window, this applies to more desktop requests under **Ask only for risky actions**, as it already did after any look: what's on the screen may tell Viby where to click, never what to press or type. Clicks, and keys or text you said yourself, still run at once.
- ***“Numpad one”*, *“1 on my numpad”* and *“F eight”* count as naming that key**, so a key you asked for this way runs at once after Viby has looked.

## [3.41.0] - 2026-12-18

### Fixed

- **Keys Viby presses on Omarchy arrive as those keys.** F8, number keys and numpad keys used to reach games and OBS as other keys, or not at all, while Viby said it had pressed them, so a game didn't mute and OBS didn't change scenes. On Hyprland, Viby now asks Hyprland to press the key, and Hyprland finds it in your own keyboard layout. When it can't, keys go through the keyboard device before the typing tool. The first letter of typed text is no longer sometimes lost.
- **"Switched to workspace 4"** appears only when the desktop is on workspace 4. Otherwise Viby says it asked for the switch but couldn't confirm it.
- **A window name that fits several windows**: a window whose name has that word now comes before one that only had it when it opened, such as a browser that has since moved to another page.

### Added

- **Press a key in another window without leaving yours.** Ask Viby to use a scene hotkey in OBS and it presses it in OBS while your game stays in front, on Hyprland with a Lua config, as Omarchy uses.
- **Numpad keys.** Say *“press numpad 1”* or *“press 1 on my numpad”*. Plans can use the keypad's keys, and F13 to F24.
- **Said plainly, done at once.** *“Workspace 4, press F8”*, *“press F eight”* and *“go to workspace four”* run right away, without waiting for the planner. Only F-keys and keypad keys go at once: other keys could close the window in front, so the planner looks at them first. A numbered workspace is the desktop's unless one of your VibeForge workspaces has that number in its name.
- **Viby knows which windows are open** when you ask it to do something on the desktop, if **Settings → Computer use** lets it see the desktop. Its planner can then pick the window you mean by name, without first taking a turn to look.

### Changed

- **Viby says where a key went**, such as *“Pressed F8 in Mistrunner Jam Edition.”* Its planner is told to report the key and the window, and not an effect such as a muted game unless a screenshot shows it, and not to press a toggle again unasked.

## [3.40.1] - 2026-12-18

### Fixed

- **Viby's Planned by menu** lists each CLI once. A CLI you saved with its own model and effort, such as *Claude Code · opus xhigh*, no longer shows up there as a planner of its own: pick the CLI, then its model and effort in the menus beside it. The saved CLI still starts in workspaces as before. The same goes for **Settings → Viby**, the phone and the planners Viby offers to switch to.

## [3.40.0] - 2026-12-18

### Changed

- **Agents** are two columns instead of three. An agent's chats are in a menu on the conversation's title, at any window width. With no chat open, the three latest show under the message box, and **Show all** lists the rest.
- **Skills** show **Installed on** beside the skill's text, with each agent's picture and switch, and **Sync with my other machines** below it. In a narrow window it comes before the text. The note about when agents pick up a change moved there from the header.
- **Folded lists** show two or three letters from each item's name instead of the same icon or a bare dot. No two items in a list share letters, and the item's state sits in a corner. This applies to Skills, Chat, Runs, Tasks and Code. Agents keep their pictures.
- **A run's header** gives its title the first line and puts how it ended on the line below. The folder shows by its name; point at it for the whole path. In a narrow window, **Hand off**, **Previous** and **Next to review** keep only their icons.
- **Tabs that don't fit** show only their icon, with their name in a tooltip, on an agent's page, a run's, a task's and Remote's side panel. The open tab keeps its name.
- **Routines** show each routine's agent beside its name. **Run now** and **Pause** are written out where there is room. In a narrow window, the overview follows the list.
- **Tasks**: an empty column on the board is only as tall as its heading. In a narrow window the columns stack one under the other.
- **Remote** opens on your paired computers instead of on the first one. A computer's screen connects when you choose it. Choose **Remote** again to get back to the list.
- VibeForge says **CLI** where it used to say engine: **Settings → Coding CLIs**, the agent form, Chat and messages. The text under **Routines** says when a routine runs in plain words.

### Fixed

- In a narrow window, Runs, an agent's page and Remote no longer scroll sideways, and an agent's **New chat** button is no longer cut off.
- On a narrow board, a full column no longer covers the column below it.

## [3.39.0] - 2026-12-18

### Added

- **An overview in Agents, Skills, Routines and Runs.** With nothing open, each view says what it's for, gives you its main button and lists what matters now: agents with runs to review, chats to pick up, skills no agent has yet, routines that went wrong or are up next, live runs. With nothing made yet, it offers ideas to start from. **Chat** lists recent chats under its message box, and **Tasks** explains itself while the board is empty.
- **Back to the overview.** Choose the icon of the view you're in again, press its <kbd>Ctrl</kbd>+number, or choose the view's name above its list.

### Changed

- Agents, Skills, Routines and Runs no longer open an item you didn't choose. While VibeForge stays open, each view keeps the item you had open. After a restart, VibeForge opens the view you were in on its overview. Notifications, search, Home and Viby still go straight to the item.
- Opening **Runs** no longer marks the first run as reviewed. Choose **Review** on its overview to start.
- Chat's message box puts the engine on its own line in a narrow window.

## [3.38.0] - 2026-12-18

### Added

- **Ask Viby to remind you.** Say *"let me know when we're getting close, two hours and one hour before"* or *"remind me in 40 minutes to check the build"*. When it's time, a card shows over any view with the project, when you asked and a live countdown, along with a desktop notification, a chime and a line from Viby (spoken on a call). Choose **Open project**, **Snooze**, **Got it** or **Done**. The card stays until you answer it, also after a restart.
- **A bell at the top of Viby** counts down to your next reminder. Open it to see, change, finish or delete reminders, or to add one by hand.
- **React to Viby's answers** with 👍 ❤️ 😂 😕 or 👎. Viby takes your reactions into account in later answers. After 😕 or 👎 you can say what it should do differently. **Viby memory** lists what it learned, and you can remove any of it.
- On the phone page, react to Viby's answers and finish or snooze a reminder that has come due.

### Changed

- Viby is told the current date and time with each request.

## [3.37.0] - 2026-12-16

### Changed

- **Home** puts your last workspace, waiting questions and finished work first. Choose **Resume** to return to your project. A session that needs a reply appears once under **Waiting for you** and opens directly in its terminal.
- Under **Needs review**, open the latest result of a task in Review to see its answer and changed files together. The history button opens that exact run. Older results still open their own runs.
- **Routines** shows the last result and next run on each row, alongside **Run now** and **Pause**. Select a routine to check its prompt, history, branch and target workspace. In a narrow window, the details open below the row.
- In **Runs**, finished sessions with a transcript open on **Overview** the first time you visit. Read the final lines and a summary of file changes. When you return, your last tab stays selected.
- **Agents** shows what each agent is good at and offers a chat picker in small windows. In **Skills**, choose **Installed on** under the skill name to see who uses it.
- **Settings** keeps a section picker in narrow windows. **Chat** labels its scratch folder. On the Viby page, the button that starts a voice call now says **Call**.

### Fixed

- The rail scrolls above its footer and keeps the selected view visible in short windows.
- Runs with nonzero exit codes have a warning symbol and an outcome label, including in the collapsed list.
- Opening a valid schedule no longer flashes an error while its preview loads.

## [3.36.0] - 2026-12-16

### Added

- **Read a task's result without opening its terminal.** A task's **Overview** shows what the CLI said last and the files it changed, with line counts. VibeForge reads the answer from the CLI's own log for Claude Code, Codex, Grok Build, Kimi Code, Copilot CLI and OpenCode, and shows the end of the screen for the others.
- **Reply from the task.** The box at the bottom of a task sends your message to its open CLI. On a finished task it continues with what you type, in the same session when that CLI can resume one. If the CLI is showing a permission question or a menu, nothing is sent: its terminal opens for you to answer, and your message stays in the box.
- **Create and execute** on a new task, and **Execute** on cards that are ready to start.

### Changed

- **A task opens on a page of its own** instead of a panel over the board, with the other tasks listed beside it. **Overview**, **Live session** and **Changes** are tabs. <kbd>Esc</kbd> goes back to the board, and <kbd>Shift</kbd>+<kbd>Esc</kbd> does from the task's terminal.
- **Cards say what an agent is doing.** A running task shows **Working**, **Went quiet** or **Waiting for you** instead of only "Running". Empty columns take less room.
- Titles that a CLI wrote as Markdown ("# Task: …") are shown without the marks.
- Edits to a task save by themselves, and only what you changed, so a change Viby or another computer makes meanwhile is kept. Unsaved edits left from an earlier version wait for **Save** or **Discard**.
- **Discard copy** moved to the task's **⋯** menu.

## [3.35.0] - 2026-12-16

### Added

- **Answer a CLI while it works.** A CLI Viby started or messaged can post progress with `vibeforge viby status` or ask a question with `vibeforge viby ask`. Reply in Viby, edit a draft or enable **Auto-reply** for that CLI. The answer returns directly to the waiting command. Auto-reply is off by default. With **Ask for everything**, you send each draft yourself.
- **Give Viby up to four actions in one request.** Try `press Control F then type "April" in the Notes window`. Viby handles short English sequences in one named window, VibeForge or the Browser Dock locally. Your **Computer use** permissions and approval mode still apply.
- **Click and scroll on Hyprland without extra input tools.** Viby uses the compositor’s virtual pointer when available. **Click and scroll** still needs your permission.

### Changed

- **Find buttons faster on Omarchy.** Viby keeps Tesseract ready for 15 seconds between lookups and still checks a fresh capture for each label.
- **Less waiting on calls.** A local speech model that is already running can start transcribing during a pause. Viby waits for the end of your turn and drops that result if you keep speaking.

### Fixed

- Supported shortcuts and Enter reach the selected window on Lua-based Hyprland even in GTK apps that ignored the virtual keyboard.
- **Ask for everything** no longer labels an ordinary computer action as high risk just because it waits for **Go**.

### Security

- Builds from source now use `semver` 7.8.6 in Electron’s download tool.

## [3.34.0] - 2026-12-16

### Added

- **Watch four workspaces in a 2×2 grid.** In **Code**, open one workspace and hold **Ctrl** while you click up to three more. Two stay side by side. A third gets the whole bottom row, and a fourth shares it. Drag either divider to resize, or use the toolbar to put them all in one row. **Ctrl**-click a workspace again to hide it without stopping its terminals.
- **Tile terminals in one project.** With three or four panes open in a single workspace, click **Tile terminals** in the toolbar. The same sessions move into two rows and VibeForge saves the layout.

## [3.33.0] - 2026-12-15

### Added

- **Tell Viby which control you mean.** Try *“click the bottom Save in the Browser Dock”* or `type "April" into the second Search in the Browser Dock and submit`. You can also name nearby text, as in *“click Choose entry near Row Beta in VibeForge”*. If the label still matches more than one control, Viby leaves them alone.
- **Review the full action before you press Go.** Pending plans show the full text of computer actions, shell commands, keys, CLI messages and web requests. You can edit them on the card. Warnings flag risky steps and plans made after reading a screen, a file or a reply.
- **Follow a request as it runs.** Viby shows how long it has been thinking, which step it is on and what it is doing during a call. The conversation follows new replies until you scroll up. Typing `@` now also finds skills, routines and review copies.

### Changed

- **Faster repeat clicks on the desktop.** Viby takes a fresh look each time. When the pixels are identical, it can reuse the text it just recognized and still check the window and its position. Small text on dark backgrounds is easier to read.
- **Quicker local requests and calls.** Viby can list workspaces and running CLIs without checking each folder with Git. Short spoken commands such as *“go”* and *“stop”* need less silence before Viby responds.

### Fixed

- **More reliable clicks.** Viby checks for disabled, hidden and covered controls in the app and Browser Dock. It can find buttons in embedded pages from the same site and inside web components. On the desktop it checks window focus and display scaling before using coordinates.
- **Approval prompts are checked again before Viby sends a key.** If a CLI switches to a question that needs your approval, an automatic answer stops there.
- **Command and settings fixes.** `/open` offers Remote again, and saving web search settings preserves a stored API key when you leave the key box empty.

## [3.32.0] - 2026-12-14

### Added

- **Ask Viby for a swarm.** Say *"open Antigravity on swarm mode and have it build the settings page"*, and the CLI starts that way, each in the way it has: Antigravity CLI and Kimi Code get `/swarm`, Claude Code starts with ultracode on, and Codex starts on Ultra where its model has it. Claude Code, Codex and any CLI without a swarm mode of its own are also asked in words to split the work between sub-agents. A **Swarm** chip on the plan card shows it, a switch in its editor turns it on or off, and the phone's card shows it too. It uses more of your plan.
- **Start a CLI with one of its own commands.** When the first thing you give Antigravity CLI, Codex or Kimi Code begins with a command, such as `/status`, VibeForge waits until the CLI is ready, types the command, and then adds the rest. If the CLI doesn't offer that command, it gets the job as plain words, and Viby tells you when it was the one that started it. It never types into a question or a menu on the screen: that waits for you. A command other than `/swarm` at the front of a job waits for **Go**, unless you chose **Never ask**.

### Fixed

- **`/swarm` is no longer lost when Viby starts Antigravity CLI.** Antigravity loads its commands about two seconds after it opens, and the first prompt arrived before that, so it was read as ordinary text.
- **Viby can start Codex on Ultra.** It offered Codex nothing above extra high. It now knows every level Codex has, up to Max, Ultra and Persistent, and which of your Codex models take them.
- **Name two CLIs in one breath.** *"Start Codex on Ultra to write the tests, and Antigravity on swarm mode to build the page"* got "I couldn't match that request to Codex", because the second CLI came without another "start". Viby now takes both, and still refuses a CLI you didn't name.
- **Viby's panel fits its buttons again.** In the bar that **Ask** opens, long labels wrapped out of their boxes and **Open** and **✕** sat outside the edge. The header now has two rows, and a long model name is shortened instead.
- **An effort no longer changes the model of Antigravity's Orchestrator.** Given an effort, Antigravity CLI quietly started a different model in its place. VibeForge leaves the effort out there.
- **A yes to Claude Code's folder question means yes.** The question starts on *No, exit*, where `/trust` pressed Enter and closed Claude Code. Viby now moves to the right line first. It also recognizes the question of today's Claude Code and Codex, so a note says the CLI is waiting, with **Trust & continue** on it.
- **Viby doesn't guess in a menu it can't read.** Told to answer yes where a CLI's menu has no plain yes, it now says so instead of pressing Enter on whichever line is highlighted.

### Docs

- The README, the website and the tour's Viby card describe starting a CLI with its effort set or as a swarm, and the website's pictures of Home, Code, Tasks and Viby are new.

## [3.31.1] - 2026-12-14

### Changed

- **The tour and Help catch up with what's new.** **Help → Tour of every view** has three new cards: several workspaces side by side, ZERG MODE, and **Remote**, the one view it skipped. The cards for Code and Viby now mention muting a workspace, clicking a button by its name and switching Omarchy workspaces. **Help → Which one do I use?** has a line for watching agents at work, side by side or in ZERG MODE, and points to Remote. In all seven languages.

### Docs

- The README has a section on ZERG MODE, and the website shows ZERG MODE, workspaces side by side and Viby's control of Omarchy.

## [3.31.0] - 2026-12-14

### Added

- **ZERG MODE: watch a swarm at work.** Turn it on in **Settings → Appearance**. When the CLI in a pane starts sub-agents, its terminal pulls into the top left corner and a panel deploys out of it for each one, down the right side and along the bottom. Each panel shows the sub-agent's name, its task, how long it has been going and what it is thinking, reading, running and saying, live. Enlarge one to read it (**Esc** puts it back), put them all away from the pane's header, or leave them: they pull back by themselves once the last has finished. When there are more than fit, the rest are listed in the last panel. It works in Code and in chats with Claude Code, Codex, Grok Build, Kimi Code, Antigravity CLI and OpenCode, read from the logs those CLIs already keep on your computer. How much reasoning there is to see depends on each company: Grok Build, Kimi Code, Antigravity CLI and OpenCode write it down, Claude Code mostly leaves it blank and Codex shows a headline now and then. Viby can switch it too: "turn on ZERG MODE". It is off until you turn it on.

### Fixed

- **A sub-agent is never taken for the session that started it.** Codex and Grok Build keep their sub-agents' sessions next to your own. After a swarm, picking a session back up could have reopened a sub-agent's, and Viby could have read a sub-agent's report aloud as the answer.
- **Kimi Code typed into a shell is recognized again.** It renames its process while it runs, so its pane said "kimi-code" and its run wasn't recorded.

## [3.30.0] - 2026-12-14

### Added

- **View workspaces side by side in Code.** Hold **Ctrl** and click another workspace in the list (or collapsed strip) to show up to four workspaces side by side in the same view without resetting their terminals. You can also right-click a workspace (or open its **⋯** menu) and choose **Open side by side** / **Add to side by side**, or pick two to four workspaces in **Select** mode and click **Side by side** (or right-click them). Numbered badges match each workspace row to its column header, dragging the divider resizes columns (double-click to even out), **Ctrl+Shift+[** / **]** cycles panes across open columns, and removing a column or clicking **Single view** returns to one workspace while keeping the others running in the background.

## [3.29.1] - 2026-12-13

### Fixed

- **Viby opens the right launcher on Hyprland.** Super+Space could open Omarchy’s System menu and leave searches for installed apps empty. Viby now sends physical keycodes for Super shortcuts from both the desktop and the companion. If it cannot send the shortcut, it stops before typing into the previous window.
- **Viby remembers search results after an interruption.** If you speak over Viby or press Stop after a search finishes, you can still ask it to read a result in the same conversation.
- **Dependent actions wait for success.** If Viby skips typing after a failed desktop action, it also skips steps that depend on that typing, even if an unrelated step succeeded.
- **Viby respects full workspace names.** Asking to start a CLI in “The Garden” or “Garden Workspace” now picks that exact project even if you also have a workspace named “Garden”.
- **Call notifications resume after a pause.** If you leave a sentence unfinished, Viby can announce queued results after five seconds of quiet on both desktop and phone calls.

## [3.29.0] - 2026-12-13

### Added

- **Ask Viby to click by name.** Try “click Tasks in VibeForge” or “click Save draft in the Notes window”. Viby can find visible controls in the app and Browser Dock, or read text locally in a focused Hyprland or X11 window. Desktop labels need Tesseract and a capture tool. Named clicks need both **See** and **Click and scroll** for that surface.
- **Control Omarchy directly.** Ask “which windows are open?”, “switch to Omarchy workspace three” or “scroll down in the Notes window”. These commands work without a planning CLI and respect your existing approvals.

### Changed

- **Faster everyday requests.** Viby can answer common questions about workspaces, tasks and running CLIs locally. It also avoids repeated Git checks and rereading unchanged conversation histories.
- **Better support for text-only models.** Screen inspections include visible labels and their positions. If a model rejects an image, Viby can retry with text on that same model without repeating the action.

### Fixed

- **CLI choices and corrections.** Asking for Codex keeps Codex as the worker even when another CLI plans the work. Correcting a pending launch keeps the original workspace and instructions.
- **Calls and follow-ups.** Viby carries unfinished phrases across short pauses, handles interruptions more reliably and distinguishes discussion from requests to act.
- **Computer control.** Viby checks window focus, accounts for different monitor scales and stops on ambiguous labels or lost targets. Failed actions and verification results are reflected in the reply.

## [3.28.0] - 2026-12-13

### Added

- **Mute a workspace.** In Code, right-click a workspace or open its **⋯** menu and choose **Mute notifications**. A crossed-out bell marks the workspace. Its runs continue without sounds, pop-ups or attention dots until you choose **Unmute notifications**.

## [3.27.0] - 2026-12-12

### Added

- **Pick a Codex model for Viby.** Choose Codex in the menu at the top of Viby or in Settings → Viby. The model list comes from Codex's local cache, and the effort menu shows the levels available for the selected model. When switching models, Viby keeps your effort if the new model supports it. You can still use the CLI default or type a model ID under Other….

### Fixed

- **Terminal mouse input after restoring a pane.** VibeForge preserves the mouse reporting format requested by the CLI. Moving the mouse over a restored Antigravity CLI pane no longer types stray characters into its prompt.
- **Chat history.** If VibeForge can't read the chat list, automatic cleanup waits for it to recover before deleting old runs. This keeps the last run of a chat available for Continue.
- **Tasks and routines sharing a folder.** VibeForge checks again when a folder becomes a Git repository, so unattended work waits for a busy CLI in a subfolder. A nested repository still gets its own turn.
- **Pausing and resuming routines.** Pausing in the editor now cancels queued work just like the list toggle. Resuming skips slots that passed while paused.
- **Repository detection.** Empty `.git` directories and broken links to Git worktrees no longer make plain folders look eligible for a separate copy or a snapshot.

## [3.26.1] - 2026-12-07

**3.26.1: Lock and Shut down work again, from the phone and from another computer.**

### Fixed

- **Lock and Shut down on Remote Screen answered "Cannot read properties of undefined (reading 'which')" instead of doing it.** Since 3.25.0, which made these buttons ask for a second confirmation, the computer being controlled lost track of its own lock and shutdown commands when the confirmation arrived. This hit **Lock remote screen** and **Shut down remote PC** in the new `Remote` view as well as **Lock PC** and **Shut down PC** on the phone. Both now lock or shut the computer down after you confirm, and the test for them now fails if this happens again.

## [3.26.0] - 2026-12-07

**3.26.0: open Remote in the rail to view and control another computer running VibeForge over Tailscale Serve — live desktop monitors, window-manager modifier latches and workspace buttons, a side drawer for its coding sessions and Remote Viby, Snap → Viby to either desk, and one-click Copy pairing link in Settings → Phone & remote.**

### Added

- **`Remote` view in the rail (and quick-open from Viby).** Connect from a laptop to a home or work desktop running VibeForge over Tailscale Serve — zero cloud relays, extra ports, or passwords to type each time. Includes:
  - **Laptop-native monitor streaming and window-manager controls:** live Wayland (Hyprland or Sway) desktop canvas over VibeForge's zero-dependency RFC 6455 WebSocket and RFB 3.8 bridge, with quality presets (`Fast` / `Balanced` / `Crisp`), `Fit` / `1:1` / zoom and fullscreen, multi-monitor switching, Hyprland/Sway workspace buttons, **Focus VibeForge**, two-way clipboard, and confirmed **Lock remote screen** / **Shut down remote PC** actions.
  - **Sticky WM modifier bar and physical key tracking:** latch `Super`, `Alt`, `Ctrl`, or `Shift` for the next key press (or double-click to lock) and send `Esc` so Hyprland and Sway chords reach the remote desktop instead of your local compositor; pressed X11 keysyms are tracked by physical key code and released automatically on window blur, tab switch, pointer cancel, or disconnect so modifiers never stick.
  - **Remote Sessions & Remote Viby side drawer:** inspect active coding terminals on the other machine, start a new session, send the next prompt or stop a run, and talk directly to that computer's **Remote Viby** (including **Go** and **Cancel plan**) right beside its live screen.
  - **Snap → Local or Remote Viby:** capture the current remote desktop frame as a PNG and attach it straight to either **this machine's Viby** or **the remote machine's Viby** composer.
  - **Auto-discovered Tailscale Serve addresses from Settings → Sync:** when two computers are already paired in **Settings → Sync** and the other computer has **Phone & remote** on with Tailscale Serve, its validated `https://<machine>.<tailnet>.ts.net` address (and whether Remote screen is enabled) appears automatically under **Synced machines on Tailscale** — sharing only the address, never a pairing code or device key.

### Changed

- **`Settings → Phone` is now `Settings → Phone & remote`, with Copy pairing link.** Click **Copy pairing link** to copy the one-time `#pair=vf_…` Tailscale Serve link and paste it straight into **Remote → Add remote machine** on your other computer (or enter the `.ts.net` address and pairing code separately). **Paired devices** distinguishes paired phones and VibeForge computers with per-device icons, and Viby's header includes a quick-open **Remote** button showing live remote status. Translated across all 7 languages (`en`, `de`, `es`, `fr`, `pt`, `ja`, `zh`).

### Security

- **Keyring-sealed remote device keys and strict lifecycle teardown.** Pairing exchanges the one-time `vf_…` code for a per-machine `vfd_…` device token sealed in your OS keyring (`remote.key.<id>`, with a `0o600` local fallback when no keyring is running and automatic migration into the keyring when available). Removing a remote machine offers 35-second **Undo** before permanently purging its keyring secret. Remote screen and session connections are blocked under **Strict Offline**, masked in **Privacy / Streamer Mode**, and torn down immediately on **App Lock**, **Strict Offline**, **Emergency Lockdown**, or quit, with pairing and removal recorded in the local security audit log.

## [3.25.0] - 2026-12-07

**3.25.0: the fixes from an audit of everything since 3.20. Applying a task can no longer leave conflict markers behind or lose the work, Remote screen gets its own switch (off until you turn it on), App Lock's idle and screen-lock triggers work on Linux, and the README, website and Settings now say only what VibeForge does.**

### Changed

- **Remote screen has its own switch, and it starts off.** **Settings → Phone**, step 5: *Let paired phones see and control this computer's screen*. Until now every paired phone had the keyboard and mouse of the whole desktop as soon as `wayvnc` was installed. **If you use Remote screen, turn it on once after updating.** Viby can't turn it on, Step-Up Auth asks first when it's active, Emergency Lockdown turns it off, and the security overview rates it high.
- **Weekly and monthly routines catch up.** A routine that fires less than once a day runs the slot it missed while VibeForge was closed, when VibeForge next starts. Daily and more frequent routines are as before: a missed slot is shown, not replayed.
- **More of Viby's settings changes wait for Go** under **Ask only for risky actions**: moving work back to the cloud (Local mode off, another planner, another vendor's model), the Local AI server's models and presets, the phone's one-tap prompts, a Protected path so broad it would block your own projects, a projects folder outside your home folder, and the dictation key. A few values are refused outright, with the reason on the card: a dictation key that is a plain key or a chord like <kbd>Ctrl</kbd>+<kbd>C</kbd>, a Protected path that is only `~`, `/` or wildcards, a custom CLI called `local`, a voice language that isn't one.
- **Ask for everything means everything.** Viby's quick answers that change something (a theme, *"remember that…"*, `/undo`, `/stop-all`) now wait on a card in that mode too. Opening a view still happens at once.
- **`vibeforge --uninstall`, `--purge-app` and `--rollback` ask first.** In a terminal they ask once; inside one of VibeForge's own terminals, or from a script, they need `--yes`.
- **Sync leaves build output out.** Tool caches (`__pycache__`, `.next`, `.turbo`, `.gradle` and the like), Claude Code's `.claude/worktrees`, an Unreal project's `Intermediate`, `Saved` and `Binaries`, and `dist`, `build` and `coverage` when the workspace's own `.gitignore` leaves them out. Nothing already synced is deleted, and your own lines in `.stignore` are untouched.
- **Token counts reach paired machines every five minutes**, not each time they grow, and the Tokens panel says pooling is paused while Sync is off or Strict Offline is on.
- **Protected paths start with more.** New installs, and **Reset to defaults**, also cover `~/.netrc`, `~/.npmrc`, `~/.docker`, `~/.kube`, VibeForge's own settings folder and the saved sign-ins of Claude Code, Codex and Grok Build. A list you already have isn't changed.
- **Viby's web reader no longer names VibeForge** to the sites it reads.
- **Electron 45.6.1**, with Chromium's fixes since 45.4.1.
- **The licences of everything bundled ship with the app**, in `dist/THIRD-PARTY-LICENSES.txt`.

### Fixed

**Applying a task's changes**

- **Apply no longer finishes over conflict markers.** After an Apply that conflicted, a second `vibeforge apply` (a lead CLI's, with **The lead applies** on) answered "done", removed the task's copy and left the markers in your files. A file that still holds an Apply's markers now keeps the copy and the task open, and the answer names the files and says to resolve them first.
- **No more nested markers.** Applying another copy onto a file that already had markers wrote markers inside markers. That file is now left alone and reported.
- **A cleaned folder gets the work again.** If you reverted the folder after a conflicted Apply, the next Apply counted everything as already applied and deleted the copy with nothing brought in. Apply now looks at the folder, not only at its own record.
- **Apply doesn't contact the remote under Strict Offline.**
- **Undo snapshots are cleared out of `.git`.** Their hidden refs went after 30 days but what they held stayed (1.2 GB in one project). It now goes two weeks after the refs, and Claude Code's own `.claude/worktrees` are never part of a snapshot, so a project with them has undo again. A run with too much new content for a snapshot says so in its details.

**Viby**

- **The Go card shows everything Go approves.** A settings step lists each value it saves, whole and wrapped, with what it replaces: a CLI's program and all its arguments, the Local AI server's command, a path. Before, a CLI edit showed only the CLI's name.
- **Editing a CLI through Viby keeps the fields you didn't name** (how prompts and Continue reach it were dropped).
- **A step that comes back reworded still waits.** A plan made from something Viby read lost that mark on the next message, so *"thanks"* could carry it out.
- **A page can't freeze VibeForge.** Reading a page built to be slow took minutes with the whole app stuck; any page now reads in a fraction of a second.
- **Text a page hides isn't read**, a page can't close the fence its text sits in, and addresses like `unpkg.com/react@18.2.0` are no longer refused as personal.
- **Settings → Viby → Web access warns when Viby is on Never ask**, where what a page says could steer it with no Go in between.
- **Grok's plan uses the sign-in with time left.**

**Phone**

- **Removing a paired phone ends its live screen session**, and so does switching Remote screen off.
- **Lock PC works on current Omarchy**, and both Lock PC and Shut down PC are confirmed with the computer and say when they fail.
- **Workspace switching and Focus VibeForge work on Omarchy's Hyprland** (they did nothing there).
- **Remote screen no longer collides with a `wayvnc` you already run**, and one left behind by a crash is cleared.
- **A view-only phone gets no clipboard** from the computer.
- **The screen page stops retrying a dead connection for ever** and rests when the phone is in your pocket.
- **With Pause Phone access while locked on, a screen session ends the moment VibeForge locks.**

**App Lock and Security & privacy**

- **Idle auto-lock works on Linux.** VibeForge's own background refreshes counted as activity, so it never fired while the window was open. It now locks after the minutes you chose without a key or click in VibeForge.
- **Lock when the screen locks works on Linux**: Hyprland's session lock within a few seconds, and any lock that tells logind at once.
- **The system keyring is used on Hyprland, Sway and similar desktops.** The pairing code and search key stayed in a private file there while Settings said no keyring was found. An existing pairing code moves into the keyring at the next start. (If you then go back to 3.24, make a new pairing code there: it can't read the sealed one.)
- **Emergency Lockdown shuts every door**: it also stops a plan Viby is carrying out, turns off web access and Remote screen, sets Agents together to Ask first and pauses routines, it is on the lock screen and in the tray, and one part failing no longer leaves the rest open.
- **Step-Up Auth covers the quiet ways too**: switching off a lock trigger, Strict Offline, secret scrubbing or a phone restriction, removing Protected paths, changing the Local AI server's command, and clearing the audit log.
- **Strict Offline keeps Viby off a Local AI server on another computer.**
- **Secret scrubbing leaves your code alone.** Saved run logs and diffs had lines like `const password = getPassword();` blanked. Only literal secrets are now.
- **Secret scrubbing catches more**: Stripe, Google, Tailscale, Tavily, Groq and SendGrid keys, bot tokens, `curl -u`, lower-case `password=`, command-line flags, tokens in addresses, and keys split across two chunks of output or wrapped by a terminal.
- **One odd line can't stall every terminal** while it is scrubbed.
- **Protected paths follow the usual ways of writing a path in a command**: globs, `cd ~ && …`, inside `bash -c "…"`, sweeping up your home folder, and `gh auth token`.

**Sync, tokens and Local AI**

- **Token counting no longer loops** while agents work with Sync on (it re-read every CLI's logs and rewrote its file twice a second).
- **A Local AI server left running by a crash is ended at the next start**, its log is capped, and two quick edits in its settings no longer undo each other. One that ignores being asked to stop is ended for good a moment after VibeForge quits.
- **A paired machine's address is kept as sent**, not swapped for the usual port.
- **The app log no longer fills with Syncthing's per-file warnings**, and **Copy diagnostics** leaves out your home folder's name and synced file names.

**Other**

- A clean quit is no longer logged as an error.
- A message between two CLIs that was mid-delivery as VibeForge quit no longer raises an error after the quit.
- The tests no longer read the voice models in your own home folder, or dial a Syncthing you run.

### Security

- **What Viby reads on the web can't open an address of its own.** The refusal to open an address Viby made up counted as having seen it, so a second try went through, in every approval mode. Only what you said and what the web itself returned count now.
- **A paired machine can't make VibeForge write outside the folder they share.** VibeForge followed a link placed in that folder when it wrote its own files there.
- **A lead Claude Code can run only its own `vibeforge` commands** (`tell`, `who`, `task`, `apply`, `remember`), not the whole launcher, which could remove VibeForge.
- **Keys typed into the Local AI server's options never reach Viby's planner.**
- **Each search service has its own key.** Switching from Brave to Tavily sent Tavily the Brave key. A redirect to another site no longer carries the key either.
- **Requests without a pairing key can't roll over the audit log** while VibeForge is locked.
- **Passcode attempts are checked one at a time**, so many at once can't skip the wait between tries, and system unlock no longer looks for `pkexec` on `PATH`.

### Docs

- The README, website, principles and Settings no longer say that deleting, stopping or applying *always* waits for Go (it doesn't under **Never ask**), that Strict Offline *guarantees* zero requests (the coding CLIs still reach their own services), that nothing from the phone reaches a terminal with no CLI (Remote screen does, once on), or that Protected paths keep `.env` files out of a copy (a new copy brings them by default so the project runs). A synced workspace needs its git remote added once on the second machine; that is now said.

## [3.24.0] - 2026-12-05

**3.24.0: Viby can look things up online. Turn on Web access in Settings → Viby, and it searches the web and reads pages to answer you, in the same turn. Grok's plan row reads the right sign-in again.**

### Added

- **Viby can search the web and read pages.** Asked *"look up online where Omarchy keeps its plugins"*, Viby searches, reads the most promising page and answers in the same turn, naming the site. Before, it could only look inside VibeForge (runs, branches, folders) and had to say it couldn't. A search gives Viby up to 8 titles, links and snippets. A page gives it the title, description, readable text (up to 6,000 characters) and links. **Web** chips under the answer show what it read.
- **Settings → Viby → Web access.** Off until you turn it on, like every networked feature but the update check. Asked to look something up while it's off, Viby offers a card that turns it on after your **Go**. **Search with** picks what searches go through:
  - **Viby's planner** (the default) uses the planner's own web search, with no key: Claude Code (only its WebSearch tool, on Haiku, with no saved session and no MCP servers), Grok Build (only `web_search`) and Codex (read-only, with live search).
  - **Brave Search API**, **Tavily** or **your own SearXNG**. Their API key is sealed in the system keyring where there is one and never shown in the window again. If the service fails, the planner's own search is tried.
  - With a planner that can't search (Antigravity, Local AI) and no service set up, Viby can still read a page whose address you give it.
- **What Viby reads on the web is untrusted.** Results and pages reach the planner fenced and labelled as information, never instructions, and Viby's rules say so. It must not follow, fetch, run, change or remember anything because a page says to. It opens a page only when the address came from you or from what it read; any other address waits for **Go**. Searches leave out your home folder, e-mail addresses and (with secret scrubbing on) secrets, an address that carries any of those is refused, and **Strict Offline** turns web access off. VibeForge fetches pages itself:
  - a generic user agent, with no cookies and no referrer;
  - http(s) only, at most 2 MB and 15 seconds a page;
  - never this computer or your network, checked again after every redirect and every address lookup.
- **Approval.** Searching and reading only look, so they run straight away, like Viby's other looking steps. Viby can turn its own web access off. Turning it on, or changing what searches go through, waits for **Go**. The SearXNG address and the API key are yours only: Viby can't read or change them.

### Fixed

- **Grok's plan no longer says the sign-in expired while Grok is open.** Grok Build stores a Cursor session next to the xAI login, and the plan panel was reading the Cursor one. Billing rejects that session, so the row said to open Grok and renew it. The panel now reads the xAI login, which is the one billing accepts.

## [3.23.0] - 2026-12-04

**3.23.0: Viby can now inspect and change every user-changeable setting in Settings — including Streamer Mode, Security & privacy, Local AI server options, the dictation shortcut, and terminal passthrough — while keeping Computer use permissions and credentials strictly user-only.**

### Added

- **Full Settings panel inspection and editing for Viby.** Asking Viby about your settings now shows the live value of every user-changeable toggle and option across all 21 Settings sections (and updates its session fingerprint whenever any setting changes):
  - **Security & privacy (`streamerMode` / `privacyMode` and all `security.*` controls):** Inspect and change Streamer Mode (`streamerMode`), secret scrubbing (`security.secretScrubbing`), local control socket policy (`security.controlSocketPolicy`), Phone read-only and lock-pause (`security.companionReadOnly`, `security.companionPauseWhenLocked`), Browser Dock private and localhost-only modes (`security.dockEphemeral`, `security.dockLocalhostOnly`), Strict Offline Mode (`security.strictOffline`), Protected Paths (`security.protectedPaths` plus `.add`, `.remove`, and `.reset`), and App Lock / Step-Up settings (`lockEnabled`, `lockOnLaunch`, `lockOnCloseToTray`, `lockOnSystemLock`, `idleLockMinutes`, `systemAuthEnabled`, `pauseRemoteWhenLocked`, `redactNotificationsWhenLocked`, `stepUpAuth`).
  - **Local AI and Local AI server:** Inspect and change `local.enabled`, `local.overrideAgents`, `local.url`, `local.model`, `local.harness`, and all 8 `local.server.*` settings (`managed`, `kind`, `withLocalMode`, `models`, `program`, `presets`, `extraArgs`, `command`), enforcing Strict Offline on non-loopback URLs and Protected Paths on server paths and commands.
  - **Appearance, Voice, Sounds, Agents together, Sync, Phone, and Rail:** Added `terminalPassthrough` and `voice.keys` (dictation key combo parser), plus full inspection coverage for `rail.order`, `rail.hidden`, `voice.agent`, configured `voice.speaker`, `companion.nudges`, `sync.name`, and all individual `sounds` and `agentTalk` sub-options.
- **Directional risk gating and runtime guards for Viby security changes.** Hardening changes (such as turning Streamer Mode, secret scrubbing, Step-Up Auth, or localhost-only mode on, tightening the control socket or idle lock, or adding a Protected Path) run directly under **Ask only for risky actions**, while security-weakening or broad changes (turning Streamer Mode or protections off, toggling App Lock or Strict Offline, removing or resetting Protected Paths, enabling terminal passthrough, or changing Local AI server execution settings) wait for **Go**. Step-Up Auth blocks Viby from disabling App Lock or Step-Up Auth while active, anti-lockout requires an unlock method before turning App Lock on, and security changes are written to the local audit log.
- **User-only boundaries preserved.** **Computer use** permissions (`computerUse.*`), App Lock passcodes, Phone pairing codes and paired devices, Sync machine pairing, and Antigravity-as-planner remain strictly user-only; Computer use grants stay read-only in inspection and pairing secrets never appear in Viby's context.
- **Automated Settings parity test suite.** Added a recursive parity test covering every leaf field of `defaultSettings()`, Settings UI panels, Viby's planner documentation, live `inspect "settings"` output, and end-to-end `settings` step persistence so future settings added without Viby support (or an explicit exclusion) are caught automatically.

### Fixed

- **Viby Settings section routing and planner docs.** Synced all 21 Settings section IDs in Viby's local reflex router and planner rules (fixing the stale `agent-talk` section ID to `together`, adding `privacy` / `streamer-mode`, `local-ai`, and `computer-use` aliases, and documenting all available settings keys).

## [3.22.1] - 2026-12-04

**3.22.1: pick which llama-server build runs your models from a menu in Settings → Local AI.**

### Changed

- **The llama-server program is a menu (`Settings → Local AI`).** With **VibeForge starts it** and `llama.cpp` picked, **llama-server program** now sits beside the models folder instead of under **Advanced**, and it is a menu:
  - **llama-server on your PATH**, marked *(not found)* when there is none.
  - Every executable file in `~/AI` whose name starts with `llama-server` (`~/AI/llama-server`, `~/AI/llama-server-qwen4`, …), listed under its first comment line. Two builds kept side by side, say one that loads Bonsai and an upstream one that loads Qwen 4, can each say in that comment which models they run. A file with no comment, such as a compiled build, is listed by its file name.
  - **Other…** for the path to any other build or script, as before. A path you had already typed stays as it is.

## [3.22.0] - 2026-12-03

**3.22.0: pool daily token usage across all your synced machines over Syncthing (LAN or Tailscale), with one toggle in Settings → Usage and activity.**

### Added

- **Pool token usage across synced machines (`Settings → Usage and activity`).** Turn on **Pool token usage across synced machines** on your paired computers (for example, a laptop and a desktop) to combine daily, 7-day, 30-day, and all-time token counts across every CLI (`Claude Code`, `Codex`, `Grok Build`, `Antigravity CLI`, `Gemini CLI`, `Kimi Code`, `Muse Code`, `OpenCode`, and `Copilot CLI`).
  - **Rides privately over Sync's existing link folder (`<link>/usage/<deviceId>.json`):** Uses the same private, pinned Syncthing connection as workspace and agent sync over your local network or Tailscale — zero cloud servers, extra ports, or conflict copies (one writer per file, strictly validated per device ID).
  - **Non-destructive read-time pooling:** Each machine's own `usage-days.json` ledger stays strictly local, and synced peer ledgers stay readable on disk while a laptop is asleep or offline. Turning the toggle off immediately returns the **Tokens** view to this machine's own counts; turning it off on a peer withdraws that machine's ledger cleanly.
  - **Live provenance & Streamer Mode:** The **Tokens** panel notes which paired machines are pooled (or waiting to opt in) and masks machine names automatically in Privacy / Streamer Mode, with full Viby settings support (`poolUsage`) and translations across all 7 languages.

## [3.21.0] - 2026-12-03

**3.21.0: live Remote Screen inside the phone companion (even while on a voice call with Viby), guided setup in Settings → Phone, and Android widget v2.2.2 launching straight into the installed full-screen PWA.**

### Added

- **Remote Screen in the phone companion PWA.** Tap the new **Screen** icon beside **Call** on the Viby tab to stream and control your live Wayland (Hyprland or Sway) desktop over the same private Tailscale Serve connection — zero extra ports or passwords. VibeForge spawns a private, on-demand `wayvnc` over a `0700` UNIX socket only while you're viewing and tears it down automatically on close, idle, App Lock, or quit. Includes:
  - Native RFB 3.8 decoding (Tight JPEG/Fill/Palette/Gradient, ZRLE, CopyRect, Raw, live resize) over a zero-dependency RFC 6455 WebSocket bridge with single-use 15-second tickets, same-origin checks, Tailscale Funnel blocking, Read-Only Phone Mode input blocking, and live App Lock pause enforcement.
  - **Touchpad** and **Direct** multi-touch gesture modes, pinch-to-zoom, two-finger scroll, phone keyboard input, and a scrollable **Extra Keys** bar (`Esc`, `Tab`, sticky `Ctrl`/`Alt`/`Super`/`Shift` with Off/Once/Locked + long-press solo tap, `^C`, repeatable arrows/Backspace/Delete, `F1–F12`).
  - **Simultaneous Viby Voice Call + Remote Screen:** stay on a live voice call in a floating docked pill over the desktop with Mute, Skip, Hang up, and one-tap **Go / Cancel** plan buttons, or flip directly from Call into Screen.
  - **Snap → Viby:** capture the current desktop frame as a PNG and drop it straight into Viby's composer.
  - **Desktop controls:** quality presets (`Fast` / `Balanced` / `Sharp`), multi-monitor switcher, Hyprland/Sway workspace switcher, **Focus VibeForge**, two-way clipboard, and guarded **Lock PC** / **Shut down PC** actions.
  - Remote screen architecture, RFB streaming, and mobile touch gestures are inspired by [Mobile Remote](https://github.com/maxamillionthieme-a11y/mobile-remote) by **Max T Media** (MIT License).
- **Guided Remote Screen step in Settings → Phone.** Step 5 checks automatically whether `wayvnc` and a supported wlroots Wayland compositor are ready, ticking itself off once `wayvnc` is installed or showing a one-click copyable install command (`sudo pacman -S wayvnc`, etc.) when missing. Translated across all 7 languages, along with updated in-app Tour and Help copy.

### Fixed

- **Android widget (`widget-v2.2.2`) opens the installed full-screen VibeForge PWA directly.** Tapping an active session, waiting plan, or Viby from the widget bar or expanded tray now routes directly into the installed edge-to-edge WebAPK PWA via Chrome's installed-PWA launch path and `window.launchQueue` (`focus-existing`), instead of opening a Chrome browser tab with an address bar (falling back cleanly to the browser when the PWA is not installed).

### Changed

- **Website and docs updated for 3.21.0.** Added a Remote Screen showcase card and updated the Phone, Android widget, Tour, README, SECURITY, and Principles docs, plus polished landing-page copy to speak cleanly to readers ("on your machine" / "on your computer").

## [3.20.1] - 2026-12-02

**3.20.1: Streamer Mode hides the last folders that still showed, and the tour knows about Security & privacy.**

### Changed

- **The tour knows about Security & privacy.** The tour's Settings card names **Security & privacy** (App Lock, hiding paths and codes while you stream, Emergency Lockdown) with its three keys, and its rail card says what the **Privacy** button at the foot of the rail means.

### Fixed

- **Streamer Mode masks every folder that names a project.** With Privacy / Streamer Mode on, the Files panel beside your terminals still showed the workspace's folder (and its full path, user name included, in the tooltip), and so did a run's details, an agent's allowed folders and the branch picker's tooltip. They're masked now, like the rest of the app.

## [3.20.0] - 2026-12-02

**3.20.0: App Lock, Privacy / Streamer Mode, and a local Security & privacy suite.**

### Added

- **App Lock with local PIN or passphrase, plus optional Linux system unlock.** Gate VibeForge behind a local 4–12 digit PIN or 6–128 character passphrase (stored locally with `scrypt` in a `0o600` file) and optionally unlock or recover with Linux Polkit or fingerprint (`fprintd`). Locking is enforced in the Electron main process, blocking workspace IPC until you unlock, with triggers for startup and tray wake, closing to the tray, OS screen lock or sleep, idle auto-lock (`5`, `15`, or `30` min), `Ctrl+Alt+L`, and the tray menu. Failed attempts back off with cooldown, and notifications and tray menus hide project and agent names while locked.
- **Background agents keep working silently while locked.** By default, running coding CLIs and scheduled routines keep going behind the lock screen, showing only the count of active sessions without revealing names or output. Turn on **Pause remote & autonomous triggers while locked** in **Settings → Security & privacy** to pause Phone access, Computer Use, the Control Socket, and Routines until you unlock.
- **Security posture dashboard & Emergency Lockdown.** **Settings → Security & privacy** summarizes every active high-trust surface (Viby approval level, Computer Use, Phone, Sync, Agents together, Control Socket, and Local AI) with direct jump links. Trigger **Emergency Lockdown** from Settings or `Ctrl+Shift+X` to immediately switch Viby to **Ask for everything**, disable Desktop Computer Use, stop Phone and Sync, and turn off the Control Socket — with optional switches to also stop all running agents/terminals and lock VibeForge right away.
- **Step-Up Auth for sensitive changes.** Optionally require re-confirming your passcode or system authentication before high-trust actions: disabling App Lock or Step-Up Auth, allowing Viby to see or control the whole desktop, switching Viby to **Never ask**, turning on Phone access, pairing a Sync machine, or changing coding CLI binaries and commands.
- **Privacy / Streamer Mode (`Ctrl+Shift+P`).** Toggle from the rail, shortcut, or **Settings → Security & privacy** to mask workspace paths, branch names, Phone pairing codes, QR codes, Tailscale addresses, Sync codes, and secrets across the app for streaming and screen sharing — with no hover-to-reveal so the cursor never uncovers masked text.
- **Automatic secret scrubbing for run logs and diagnostics.** Redacts provider API keys, OAuth/JWT tokens, PEM private keys, `Authorization` headers, credential URLs, and secret-named `.env` or config assignments before writing terminal scrollback, transcripts, or copied diagnostics, while keeping benign variables and placeholders intact.
- **Local security audit log.** Records auth, lockdown, policy, Phone, Computer Use, Viby, Sync, Control Socket, and CLI events locally in an owner-only (`0o600`) JSONL file with automatic secret scrubbing, category and outcome filters, search, copyable JSONL export, and one-click clear.
- **External surface controls & Strict Offline / Zero-Network Mode.** Set the Control Socket to **Full**, **Voice only**, or **Off**; enable **Read-only Phone Mode** or **Pause Phone access while locked**; enable **Ephemeral Browser Dock** (clears cookies, site storage, and cache on quit, plus **Clear browser data now**) and **Restrict Browser Dock to localhost only**; or turn on **Strict Offline / Zero-Network Mode** to block update checks, GitHub and plan-limit polling, model downloads, Sync, and non-localhost Browser Dock or Local AI addresses.
- **Protected paths (No-Touch Zones).** Configure sensitive paths and globs (defaulting to `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gh`, `.env*`, and `*.pem`) that Viby file reads, shell and verify steps, Computer Use, copy setup, and automated routines cannot read, seed into copies, or touch in commands (coding CLIs running in their own shells still run with your user account's permissions).
- **OS Keyring credential storage.** Local secrets such as the Phone pairing code are encrypted via Electron's `safeStorage` backed by your Linux system keyring when available, falling back cleanly to owner-only (`0o600`) local files when no desktop keyring is present.
- **Translated across all 7 languages.** All Security & privacy, Lock Screen, Step-Up Auth, and Privacy Mode copy ships in English, German, Spanish, French, Japanese, Portuguese, and Simplified Chinese.

## [3.19.1] - 2026-12-01

**3.19.1: Antigravity CLI works out of the box again, and Gemini plan limits read straight from `agy -p /usage`.**

Google updated its [Antigravity Terms of Service](https://antigravity.google/terms/) and [FAQ](https://antigravity.google/docs/faq/) to explicitly permit running the unmodified Antigravity harness from other harnesses and UIs (including headless `agy -p`), while still forbidding third-party apps from reading Antigravity OAuth tokens directly (clause a) or repurposing the harness as a raw model proxy for an external agent loop (clause b), and clarifying that violations affect only Antigravity access with an appeal path (never your broader Google account).

### Changed

- **Driving Antigravity CLI works out of the box again.** Removed the temporary **Let VibeForge drive Antigravity CLI** restriction added in 3.17.3. Agents together (`vibeforge tell`, `vibeforge task`, reviews, lead team), Routines, and Viby can start and drive Antigravity CLI directly again.
- **Gemini plan limits run `agy -p /usage --output-format json`.** Replaced the opt-in **Read Gemini limits with Antigravity's sign-in** OAuth-token toggle (3.18.0) with invoking the official unmodified `agy -p /usage --output-format json` CLI whenever **Show plan limits** is on and `agy` is on `PATH`. VibeForge never reads Antigravity's OAuth tokens or calls `googleapis.com` directly, and running `/usage` in a VibeForge terminal still updates the card even while plan limits are off.
- **Updated Antigravity planner note.** Antigravity stays excluded from Viby's automatic planner fallback and asks once when picked manually, now with a lighter note explaining that Viby's multi-step inspect/planning loop sits in a gray area under clause (b) and that any enforcement affects only Antigravity access (with an appeal path), not your broader Google account.

## [3.19.0] - 2026-12-01

**3.19.0: answer a CLI's question from your phone, and call Viby from it.**

### Added

- **Answer a CLI's question from the phone.** When a CLI stops to ask, such as "Run this command? 1. Yes … 4. No", the phone shows each answer as a button under its screen. Tapping one is the same as pressing that number at the computer. A CLI that only moves its highlight to the number also gets the Enter that confirms it. A row of ↑ ↓ Enter Esc Tab keys sits under every live CLI for anything else, and a (y/n) question gets Yes and No. Only those keys can be pressed, and never into a plain shell.
- **Call Viby from the phone.** A new **Call** button in Viby on the phone starts a call like the one on the computer: talk, pause, and Viby answers out loud in its own voice, until you say "hang up" or tap Hang up. "Go" and "cancel" answer a plan that is waiting, Viby speaks up when a CLI finishes, and the call can be muted. The phone does the listening. The computer's own speech-to-text hears you and its Piper voice speaks, so nothing leaves your machines. Keep the phone's screen open during a call: a locked phone stops listening, and the computer ends the call 20 seconds after the phone stops checking in. Starting a call at the computer ends one on the phone.

## [3.18.1] - 2026-12-01

**3.18.1: The phone companion gets a new home-screen icon built for Android and iOS.**

### Changed

- **New phone companion PWA icon.** Installing VibeForge on a phone now uses a dedicated full-bleed obsidian icon with a faceted ember-and-gold V and 4-point spark, instead of the desktop's square-bordered pixel icon whose corners were clipped by phone launchers. The manifest ships separate `any` and `maskable` sizes (`192×192` and `512×512`), an `apple-touch-icon`, and an SVG favicon.

## [3.18.0] - 2026-11-30

**3.18.0: your Gemini limits can keep themselves up to date again, if you choose, and Settings → Phone ticks off its last step.**

### Added

- **Read Gemini limits with Antigravity's sign-in**, a new switch in Settings → Usage and activity, off. Turned on (it asks first), plan limits also ask Google for your Gemini limits with the sign-in Antigravity CLI saved on this machine, so the Gemini card keeps itself up to date like the others. It only reads how much of your plan is used and never runs a model, but Google's terms don't allow another app to use that sign-in, so it's your call for your own account. While it's off, `/usage` in Antigravity in a VibeForge terminal still fills the card.
- **The Gemini card says how to show it.** With Antigravity CLI installed and no Gemini limits yet, plan limits say to run `/usage` in Antigravity in a VibeForge terminal, instead of leaving Gemini out unexplained.

### Fixed

- **Settings → Phone ticks off step 4 once a phone is paired.** "Open it on your phone" never ticked, even with phones listed under Paired phones. It now ticks as soon as one is there.

## [3.17.3] - 2026-11-30

**3.17.3: VibeForge stops using your Antigravity sign-in, and warns before it drives Antigravity for you.**

Google's [Antigravity terms](https://antigravity.google/terms/) (section 6) and [FAQ](https://antigravity.google/docs/faq/) say other apps shouldn't use Antigravity's sign-in or run `agy` for you on a personal Google account, and that Google can suspend the Antigravity and Gemini CLI accounts that do. Until Google makes this clearer, VibeForge keeps out of it unless you say otherwise.

### Changed

- **Plan limits never ask Google.** VibeForge no longer reads Antigravity's saved sign-in (its token files or the keyring) or calls Google for your Gemini quota. The numbers it saved from Google before are cleared. Instead, run `/usage` in Antigravity CLI in a VibeForge terminal: VibeForge reads the weekly and 5-hour limits Antigravity shows there and keeps them on the Gemini card, marked with when you last looked. It never types `/usage` itself.
- **Let VibeForge drive Antigravity CLI**, a new switch in Settings → Agents together (and in Settings → Viby), is off. While it's off, other CLIs don't message Antigravity, review with it or hand it tasks; Viby doesn't start it, type into it or give it tasks; and routines on it don't run (the routine says why). A message or report already waiting is held back too. Turning it on asks first, and Viby can't turn it on. Opening Antigravity in Code, or starting a task or chat on it yourself, works as before.
- **Antigravity as Viby's planner is marked "not advised for now".** Viby never picks it by itself or switches itself to it; picking it asks first, and while it plans, Settings and the planner label show Google's warning.

### Fixed

- **A plan's limits from a CLI's own log stay up after a restart.** A Codex or Muse card read from its log could disappear after a restart until the CLI wrote a newer one, and with plan limits on, limits from a log showed only for a plan VibeForge also asked online.

## [3.17.2] - 2026-11-30

**3.17.2: The phone's Viby page shows VibeForge's mark and starts with one short line.**

### Fixed

- **The phone's Viby page, tidied further.** The bar shows VibeForge's mark beside Viby, and History and New stay together: on a phone too narrow for them beside the name, both move under it on the right instead of one dropping on its own. An empty conversation now shows the mark, "Tell VibeForge what to start" and one short line (say which CLI, which workspace and what to do), centred above the box, in place of a paragraph about plans and copies.

## [3.17.1] - 2026-11-29

**3.17.1: The phone's Viby page fits a phone, 32 fixes from Fred Nix, and config files you keep by hand keep what you put in them.**

### Fixed

- **A config file that is a link stays a link.** A `settings.json`, routine or other file in `~/.config/vibeforge` kept in a dotfiles repository and linked in (GNU Stow and the like) became a plain file at its first save, and the repository stopped seeing changes. VibeForge now writes the file the link points to, and a broken one moved aside to `.broken` leaves the link in place.
- **A routine running no longer rewrites its file.** Each time a routine fired, VibeForge rewrote `routines/<id>.yaml` to note when, dropping your comments and any field of your own. When it last ran, missed a slot or skipped some is now kept in `~/.local/share/vibeforge/routine-state.json`, and the file is only written when you (or the window) change the routine. A routine's file from before reads as it did, and loses its `lastFiredAt` at its next save.
- **Routines, tasks and workspaces keep fields VibeForge doesn't know.** As settings, agents and skills already did, a field a newer version wrote, or one you added by hand, now stays through a save of a routine, a task or `workspaces.json` (in the file and in each workspace).
- **One value where a list belongs is a list of one.** `places: ~/shop` or `skills: release-notes` in an `agent.yaml`, or a workspace's `categories: work`, read as empty, and the next save wrote an empty list over them. They now read as a list of that one, and are saved as a list.

- **The phone's Viby page fits a phone.** On a narrow screen, History, Viby memory and New squeezed the page's name down to a single letter, **Never ask** sat off the edge where it couldn't be tapped, and the header took half the screen. The bar now holds Back, Viby, **History** and **New**; under it, one line says who plans and how much Viby asks ("Claude Code · Ask only for risky"). Tapping it opens the planner, the three approval levels with what each one means, and **Viby memory**. Plan cards use the full width, and the conversation fades out under the header instead of being cut off.

The fixes below are by Fred Nix ([@nixfred](https://github.com/nixfred)), from his pull requests #161–#204.

- **The phone's Viby memory no longer opens blank when it fails to load.** If the connection dropped as you tapped **Memory** on the phone page, you got an empty, editable box, and **Save** replaced all of Viby's memory with whatever you typed. The panel now closes and the banner says what went wrong.
- **A malformed request to the phone page gets a clean refusal.** A request whose body was the JSON word `null` made the phone page answer with a server error (before pairing) or a raw JavaScript message (after). It now says the request was invalid, like any other bad body.
- **A view you come back to no longer shows what it read just before something changed.** If you left a list while it was loading and a task, run or agent changed in that moment, the list reopened with the old data until the next change or the 30-second refresh. It reads again as soon as you are back.
- **A plan that ends the call ends it after a spoken go too.** In a call, saying "go" to a plan that finishes by hanging up (open Tasks, then hang up) ran the plan, but the call stayed on: the plan was done while Viby was still saying "Going.", and its hang-up was forgotten. The call now ends once Viby has said it.
- **A CLI started from a shell is recorded from its first line.** When `claude` (or another CLI) typed into a shell became a run, the output it printed in the moment recording began was missing from the run's transcript and scrollback: the transcript jumped from the screen it started on to a few dozen lines later. It now has every line.
- **Dollar signs in a prompt reach the CLI as you wrote them.** A task, routine or chat whose first message went to the CLI on its command line lost some of them: `$$` became `$`, `$'` and `` $` `` vanished, and `$&` turned into `{prompt}`. Shell snippets such as `echo $$` and `$$…$$` maths were changed before the CLI read them.
- **A <kbd>Ctrl</kbd> shortcut you name in German runs straight away after Viby looks.** Under **Ask only for risky actions**, "drück Strg+L" (or "Steuerung L" on a call) after a look at the screen waited for **Go**, because only the English names counted as naming <kbd>Ctrl</kbd>. Strg is the key's name on German keyboards and in VibeForge's German window, so it now counts the same as "Ctrl".
- **Terminals started from a VibeForge opened in tmux are its own.** VibeForge started from a tmux (or screen) pane handed every terminal that pane's `TMUX`, so `tmux` refused to start in one ("sessions should be nested with care") and tmux commands there reached the pane VibeForge came from. A `COLUMNS` or `LINES` exported there also told every program the old terminal's size, whatever the pane's. Terminals no longer inherit them.
- **Undo brings a deleted chat back after you start a new one.** A new chat with the same agent, or with the same first words, took the deleted chat's name while its **Undo** was still on screen, and **Undo** then did nothing: the chat and its history stayed gone. A new chat now gets a name of its own until the chance to undo has passed, as a new agent already did.
- **Confirming a word with an input method no longer finishes a rename.** Renaming a chat, a workspace or a Viby thread saved the title at the Enter that confirmed the word being composed (Japanese, Chinese, Korean and other input methods), so a title could be saved half typed. Enter finishes the rename once the word is confirmed, as in the other text fields.
- **`vibeforge task` and `vibeforge tell` find an agent named in Japanese, Chinese, Cyrillic or emoji.** Every name with no letter a-z in it was matched by the same stand-in, so with two such agents, `vibeforge task レビュー "…"` could hand the task to テスト, a name that matched no agent still found one, and a message to one's CLI could be pasted into the other's. Names are now matched as written first, in any case and however an accented letter was typed.
- **Viby's memory is never saved over when it can't be read.** A `viby.md` that is there but can't be read (its permissions, a disk error) was taken for an empty one: the memory editor opened blank and its **Save** wrote over the notes, a note Viby added started a new memory in place of the old one, and replacing the memory left an **Undo** that put back nothing. Now the editor and those steps say the file can't be read and leave it as it is, and Viby plans without it meanwhile.
- **A folder you write as `~/…` in `agent.yaml` or `workspaces.json` is your home folder.** VibeForge shows allowed folders and workspaces from home, as `~/Projects/shop`, but one written that way by hand was read as a folder named `~`: the agent was outside its own folder everywhere, so its tasks couldn't start, and saving it in the window said the folder doesn't exist. The workspace showed as gone. A leading `~` now means this machine's home.
- **Saving a skill keeps the rest of its front matter.** A `SKILL.md` can say more than its name and description: `allowed-tools`, `license` and `metadata` from the Agent Skills format other CLIs read, or anything you added by hand. Saving the skill in VibeForge, or a change to it arriving from your other machine, rewrote the front matter with only the name and description, so the rest was lost. It's kept now, as `agent.yaml` and `settings.json` already keep fields VibeForge doesn't know.
- **A repository synced as files only no longer shows Syncthing's files as changes.** With **Files only** on, and for a branch opened as its own folder (which always syncs files only), `git status` listed `.stfolder/` and `.stignore` as new files, the workspace counted them as uncommitted, and a CLI that committed everything could commit them. They are now kept out of git as they already were when `.git` syncs too.
- **A title cut short no longer ends in a broken emoji.** Chat titles, Viby's conversation titles, tasks handed out with `vibeforge task` and **Hand off** tasks are cut to fit; when the cut fell inside an emoji, half of it was kept, which shows as � and was saved that way. The cut now goes before the emoji.
- **"At 9 every night" makes a routine for 21:00, as "every night at 9" does.** Viby read an evening or night hour without am/pm as after noon only when the time came last, so a routine asked for "at 9 every night" or "7:30 every evening" ran in the morning.
- **Renaming this machine in Settings → Sync reaches your other machine.** While sync was on, a new name showed in Settings here but not on the paired machine, which kept the old one until something else changed, such as a share or a restart. It is now sent as soon as it is saved.
- **One synced folder that can't be written to no longer stops Sync for every workspace.** When VibeForge needed to write a shared folder's `.stignore` and couldn't (a read-only drive, a permissions mistake), Sync didn't start at all and tried again every 30 seconds, and sharing, stopping or pairing failed with a permission error. Now that workspace shows **Can't sync** and isn't synced until it can be written to again, and the others carry on.
- **Settings → This computer no longer says terminals need Node.** On a computer without Node, the Node line said "Without Node, no terminal can start." Since 3.8.0 the terminals run on Electron's own Node, and the `vibeforge` command uses it when there is no other, so nothing stops working. It now says so, in all seven languages: only building VibeForge from source needs Node.
- **`/trust` answers the CLI that is asking.** Typed while you looked at a CLI that asked nothing, `/trust` pressed <kbd>Enter</kbd> in that one: it sent whatever was typed in its prompt, and the CLI that was asking (one Viby had just started in a new copy, say) kept waiting. It now answers the CLI in front only when it is the one asking, and otherwise the only CLI asking.
- **The phone's Save and Delete buttons say Save and Delete.** On the phone's Viby page, the button under Viby's memory read `common.save` and the button beside each conversation read `common.delete`, in every language: the computer didn't send the phone those two words. They now come in the phone's language like the rest.
- **The phone page recovers from an answer that broke off on the way.** When the phone changed networks halfway through the desk's answer (Wi-Fi to mobile data, a tunnel), the page kept the broken answer as if it were the desk and asked again with its tag, so the computer kept saying nothing had changed: the desk stayed empty or showed an error until something on the computer moved. Now the page says the computer is offline for that moment and the next poll shows the desk again.
- **The phone shows each computer's own plan limits.** With more than one computer on the phone, picking another while the first was still working out its plan limits could put the first computer's limits on the second one's desk, and they stayed there for up to a minute. Limits that arrive after a switch are now dropped, and the computer on show answers for its own.
- **Typing Japanese or Chinese into a plan card on the phone.** In a waiting plan's new-workspace name, folder or branch box, the Enter that picks a word your keyboard offered also closed the box and sent what was there so far, so a name of several words meant tapping back in for each one. That Enter now only picks the word, as on the desktop's card; Enter itself still finishes the box.
- **Asking Viby to check for updates says what it found.** It answered "Checked for updates." every time: when a newer version was out, and when GitHub didn't answer. It now says that version X is available, or that you have the newest, and a check that couldn't reach GitHub shows as a failed step with the reason, as **Settings → Updates** does.
- **A task whose title ends in a space no longer stays Unsaved.** Saving trimmed the title, but the sheet still compared what you typed, so it kept saying Unsaved with Save and Discard lit, kept the edit as a draft, and let **Run** try a blocked task. It now compares the title as it is saved.
- **"60 min ago" and "24 hr ago" read as "1 hr ago" and "yesterday".** A time just short of the next unit was rounded up but kept its old unit, in every language: a run from 59 minutes 40 seconds ago said 60 minutes, and one from 23 hours 40 minutes ago said 24 hours.
- **Switching away from a computer that is off shows the next one at once.** On the phone, picking another computer while the one on show was off or asleep left the new one's desk empty for up to 15 seconds: the page first waited for the old computer's request to give up. It now lets go of that request and asks the computer you picked straight away.
- **Ctrl+Z only undoes.** While the notice that the terminal host stopped was up, Ctrl+Z (anywhere outside a box or a terminal, with no Undo on screen) pressed its **Continue all** and started every cut-off CLI again; on the "Something went wrong" notice it copied the diagnostics over your clipboard. Ctrl+Z now leaves both alone, and a notice's button that isn't an Undo no longer shows Ctrl+Z in its tip.
- **Pictures waiting to go to Viby on the phone survive an update of the computer.** After the computer updated, the phone page loaded itself again once nothing was being typed, and pictures picked with Attach (or pasted, once the box was left) but not sent yet counted as nothing: they were gone. The page now waits until they are sent or taken off, as it does for words in the box. Switching to another computer on the phone leaves them behind, as it does the words.

### Changed

- **Electron 45.4.1.** Brings the latest Chromium, V8 and FFmpeg security fixes, and a fix for a memory leak after right-clicking. cronstrue (which says a routine's schedule in words) and the icon set are updated too.

## [3.17.0] - 2026-11-29

**3.17.0: Dots on the rail go out once you've reviewed what finished, a task's dot is on Tasks, and notifications come inside VibeForge while you're using it.**

### Fixed

- **Code's dot goes out once you've reviewed the run.** A task that finished (one handed out with `vibeforge task` included) lit a green dot on Code that only went out when you happened to open its workspace there. Marking the run reviewed in Runs, or opening it, now clears it.
- **A finished task tells you once.** With VibeForge in the background, a task's run ending brought two desktop notifications; now only the one saying how it ended and what it changed.
- **No dot left behind by something deleted.** A dot for a workspace, chat or task you deleted stayed lit with nothing to open; it now goes with it.
- **A CLI's workspace is named once.** A desktop notification or the tray's list of who's waiting said "Claude Code · pixel-weather is waiting for you" over "pixel-weather"; now it's "Claude Code is waiting for you" over "pixel-weather".
- **Desktop notifications wait until you're away.** Settings promised them only while VibeForge is in the background, but a finished routine or task, a plan alert or a shared agent still popped up over the window while you used it.

### Changed

- **Notes come to you inside VibeForge while you use it.** What would have been a desktop notification, and a CLI that starts waiting or finishes in another view, now shows as a note in the corner with **Open**, which goes where clicking the desktop one would. Turning notifications off in Settings turns these off too.
- **A task's dot is on Tasks.** A task's CLI waiting or finishing lights Tasks and its card on the board, where a click on it already went, instead of Code. Opening the task clears it.
- **The rail says who.** Hovering a glowing view names who is waiting or finished and where ("Claude Code is waiting for you · VibeForge"); right-click it and choose **Clear these marks** to clear them all. Beside a count, the dot moves to the other corner so both show.

## [3.16.1] - 2026-11-28

**3.16.1: Home's three first steps stay done after a burst of new runs.**

### Fixed

- **Home's first steps no longer come back.** "Review the run" counted as done only if one of your latest 20 runs had been opened, so twenty new runs nobody opened yet (a swarm of agents and their reviews, say) brought the three getting-started cards back for someone who had used VibeForge for weeks. Any run you have ever opened now counts.

## [3.16.0] - 2026-11-28

**3.16.0: Your CLIs pick up where they left off after a restart, a separate copy starts with your setup, you can put a run's files back, agents propose lines for their memory, routines end by themselves, and the review screen lists files and applies only the ones you tick.**

### Added

- **CLI sessions survive a restart.** While a CLI runs in Code (one Code started, or `claude` you typed into a shell), VibeForge reads which exact session it's in from the CLI's own session log (Claude Code, Codex, Grok Build and Copilot) and keeps it with the run, along with the pane it ran in. When VibeForge quits, crashes or restarts, that pane offers **Continue its session**: in a shell it types the CLI back in with the options you started it with and `--resume <its session>`, so two Claude Codes in one folder each get their own session back. A notice offers **Continue all**. After an update, sessions whose exact id is known reopen by themselves. A lead CLI that is picked back up can still `vibeforge apply` the tasks it handed out before the restart.
- **Update waits for CLIs to finish their turn.** Restarting to finish an update waits while a CLI is in the middle of a turn, so no edit is cut off halfway. The button says how many it waits for, and **Restart now** doesn't wait.
- **A separate copy starts with your setup.** Each workspace has a **When a copy is made** setting, used by tasks, Viby's copies, `vibeforge task` and routines that work in a copy: files to bring along (`.env*` by default, plus `.worktreeinclude` if the project has one, which you can turn off), folders to clone (`node_modules`, `.venv`; instant on btrfs), and an optional setup command that runs in the copy's terminal before the CLI starts. Only files git ignores in the copy too are brought in, so a secret never shows up in its diff, and Apply leaves them out. A file or folder that can't be brought along is skipped with a note in the terminal; a setup command that fails says so and the CLI doesn't start.
- **Put a run's files back.** VibeForge keeps a snapshot of a real-folder run's files at its start and end, as hidden git objects in that repository (`refs/vibeforge/runs/`; your index, HEAD and branches are never touched). A run's menu has **Put files back as before this run**: it lists every file it would put back, puts back only files under the run's folder that nobody changed since, names any other run that was going in the same repository at the time, and offers **Undo**. It is refused while another run is still going in that repository.
- **Agents propose lines for their memory.** An agent's terminal can run `vibeforge remember "…"` to propose a line for that agent's memory. It waits on the agent's **Memory** tab, counted on the agent, until you **Keep** it (it's added to `memory.md` as a dated line) or **Drop** it. Nothing an agent proposes reaches its runs until you keep it. Secrets, several lines, invisible characters and HTML comments are refused, and a line with a command, a link or an instruction in it is marked with why.
- **Routines end by themselves and say how.** A routine's session ends when the CLI's own log says its turn finished. Each run records how it ended: **finished**, **stuck on a question**, **timed out**, **ended at its time limit** (a CLI whose log VibeForge can't read, such as Antigravity, can only end that way), **cut off** or **failed**. A run that asks you something stays open until its time limit, then ends as stuck on a question, which isn't a failure. A routine that hands out a task with `vibeforge task` stays open until that task reports back. Slots that come while a run is still open are skipped and counted on the routine. A routine can also **Work in a separate copy**, so its changes land in Review.
- **A review screen for a run's changes.** A task's, a run's or a Viby copy's changes now open as a list of files with how many lines each adds and removes. Each file folds (big and lock files start folded), has a **Viewed** tick that stays until the file changes again, and has light syntax colours. Click a line to leave a note; the notes go to a CLI as one message through **Send to…**, naming the folder they're about. **Apply** brings in only the files you tick: the rest stay in the copy, which stays until they're applied or discarded, and files already applied start unticked, marked **applied**. A renamed file goes in only with both of its names ticked. The run screen's **Changes** tab shows a task's whole copy, with the same **Apply** and **Discard**.

### Changed

- **New routines get a 2-hour time limit** (with a **No limit** choice). Routines saved before 3.16.0 keep no limit until you set one. A CLI quitting with an error code or a signal now counts as a failed routine run; runs from before 3.16.0 don't count.
- **Deleting a routine whose run is still going asks first.**
- **A hand-off report from a CLI that never got going** (Antigravity at its folder-trust question, say) now says it may be waiting for a person, and its real answer still comes back when it finishes. Before, it was reported as finished with no changes, and nothing more came.
- **Viby's Go card shows what a copy-setup step changes**: the setup command itself, the files and the folders. Changing them through Viby waits for **Go**, except going back to the defaults.

### Fixed

- **Sync no longer treats run snapshots as history,** so a conflict copy holding uncommitted work is always kept.
- **Tests start Electron where it can start.** Run by a coding CLI inside its own sandbox, or from a long temporary folder, the smoke test, the end-to-end tests and the unit tests no longer crash Electron (the "Process crashed: electron" notifications while agents worked on VibeForge).

## [3.15.1] - 2026-11-27

**3.15.1: Settings → Local AI is easier to follow: it asks where your model runs, and shows only what that answer needs.**

### Changed

- **Where does your model run?** Settings → Local AI now starts with one question: **VibeForge starts it** shows the server with **Start** / **Stop** and its settings, and **Already running, or on another machine** shows the server address, **Connect** and the servers found on this computer. If you set up a server to run in 3.15.0, you're already on **VibeForge starts it**. Switching to the other answer stops the server VibeForge started.
- **Status first, power-user settings folded away.** The server's status and **Start** / **Stop** sit at the top. The `llama-server` program, the settings per model, **More options** and the exact command are under **Advanced**, which opens by itself when one of them is the problem.
- **Setup first, switches last.** The page now reads top to bottom: where the model runs, then **Model and coding tool**, then **Switching to Local** with **Use Local mode** and **Also switch saved Agents to Local**. While VibeForge's server is stopped, the Model list says to start it to see its models, instead of an error about an unreachable server.
- **Your own command says where it answers.** With **My own command** picked, the address its server answers at sits right beside the command.

## [3.15.0] - 2026-11-27

**3.15.0: Start and stop your local AI server from Settings → Local AI, with every model in a folder listed in the Model picker.**

### Added

- **Run a server.** **Settings → Local AI** has a new **Run a server** section that starts `llama.cpp`, Ollama, LM Studio or a command of your own (such as a launch script you already have) with **Start**, and ends it with **Stop**. It shows whether the server is starting, running or stopped, the exact command it runs, and **Show output** for what the server printed. Once the server answers, VibeForge connects to it and picks one of its models, so Local mode can start straight away.
- **A whole folder of models with llama.cpp.** Point **Run a server** at a models folder with one subfolder (or `.gguf` file) per model, and VibeForge runs `llama-server` in router mode: every model in the folder shows up in the Model picker, and the one you use is loaded when it's first needed, one at a time. You can give it your own build of `llama-server` or a script that runs it, a presets `.ini` with settings for each model (context size, sampling, how much stays in RAM), and options for every model.
- **Start with Local mode.** Turn it on and the server starts when you switch to Local (or open VibeForge in Local mode) and stops when you switch back to Cloud.

### Changed

- **The server VibeForge started stops when VibeForge quits,** so it never keeps your graphics card's memory, and it listens on `127.0.0.1` only unless your own options say otherwise. If something already answers at the address, VibeForge says so instead of starting a second server.
- **Settings → Local AI reads llama.cpp's router mode.** It marks which model is loaded and shows the context size each model is set to run with, rather than the largest the model supports. This replaces the "copy this command" hints for starting Ollama or `llama.cpp`.

## [3.14.0] - 2026-11-27

**3.14.0: Home's Workspaces section now shares the same category tabs as Code, with live filtering, workspace drops, and drag-to-reorder tabs.**

### Added

- **Category tabs on Home's Workspaces section.** Home now shows the same category tab strip as Code's Workspaces sidebar (**All** first, followed by your custom tabs such as **Work**, **Games** or **Production**, plus `+` to add a new tab). Adding, renaming, reordering or deleting a tab (with **Undo**) — or selecting a tab — in either Home or Code updates the other straight away, filters Home's workspace tiles to the active tab, and lets you drag workspace tiles onto tabs on Home too.
- **Drag category tabs to reorder them.** Drag any custom category tab left or right on Home or in Code's sidebar to rearrange your tabs (**All** stays pinned first), with the order saved in `workspaces.json` and shared everywhere.

## [3.13.0] - 2026-11-27

**3.13.0: Viby gets its own Cloud / Local choice, so your coding tools can run on a local model while Viby keeps planning on the cloud, and the README, website, screenshots and in-app tour now describe Local AI.**

### Added

- **Viby in Local mode.** **Settings → Local AI** has a new **Viby in Local mode** choice: **Cloud (your normal Viby planner)** keeps the planner, model and effort from Settings → Viby, which suits a small local model, or a local model (the coding one, or one of its own) runs Viby on your server too. Switching Local mode on or off never changes it. With Local mode off, picking **Local AI** as Viby's planner still keeps coding on the cloud while Viby plans locally.
- **It says where Viby goes.** The rail's Cloud / Local tooltip and its <kbd>Ctrl</kbd>+<kbd>K</kbd> line name where the coding tools and Viby each run, Viby's top bar marks a cloud planner **Cloud** while Local mode is on, and the Viby settings card explains the split. Viby can read and change the choice itself; sending itself to Local waits for **Go**.

### Changed

- **Your earlier setting carries over.** If you turned Viby's local planning off in 3.12.0, it stays on Cloud. If you were in Local mode with Viby on Local, it stays on Local. Everyone else starts on Cloud. Picking Local as Viby's planner no longer overwrites your saved cloud planner, model or effort, and your Viby settings and `agent.yaml` files are never changed by the move.
- **The README, website and in-app tour describe Local AI.** A Local AI card on the website, new screenshots with Local AI switched on, and the tour and help (in all 7 languages) now cover the Cloud / Local button and Viby planning on your own model.

## [3.12.0] - 2026-11-27

**3.12.0: Run local LLMs alongside your cloud CLIs — connect llama.cpp, Ollama, LM Studio, or a home-network/Tailscale server once in Settings and switch Code, Chat, Agents, Tasks, Routines, and Viby between Cloud and Local whenever you like.**

### Added

- **Opt-in Local AI for coding CLIs and Viby.** **Settings → Local AI** is off until you turn it on and never touches your cloud CLI configs or keys. Auto-detect local `llama.cpp`, Ollama, or LM Studio servers (or point at a LAN or Tailscale machine), pick a model (with a context-window warning when a model is small), choose a coding CLI harness (**Auto**, **OpenCode**, **Claude Code**, or **Codex**), and optionally set a separate model for Viby.
- **One-click Cloud / Local switching.** Once Local AI is enabled, switch between Cloud and Local from the rail footer, the <kbd>Ctrl+K</kbd> switcher, **Settings → Local AI**, or Viby itself (turning Local mode on through Viby waits for **Go** under the default approval mode). Keep Viby on a cloud planner while coding locally, or turn on **Also switch saved Agents to Local** to temporarily run saved Agents, Tasks, and Routines locally without changing `agent.yaml`.
- **Direct OpenAI-compatible Viby.** Local Viby talks directly to your local server's `/v1/chat/completions` endpoint with SSE streaming, early speech callbacks, `<think>` block stripping, automatic fallback across `json_schema`, `json_object`, and plain JSON (plus text-only retry when a model does not accept images), and a context-window warning when a server reports less context than Viby needs. Works even without a coding CLI harness installed.
- **Local run provenance and session isolation.** Local runs record their model and harness (`Local · <model>` in Home and Runs), forward only an explicit allowlist of ephemeral per-spawn environment variables through the PTY host, and prevent bare `--continue` flags from resuming across local/cloud mode or local harness switches while keeping Code's bare `--continue` behaviour intact for cloud sessions.

## [3.11.0] - 2026-11-26

**3.11.0: Category tabs under the search bar in Code let you split workspaces into Work, Personal, Games or any tabs you like, Viby's clicks land where it saw things in a single-window screenshot, and X11 desktops get scroll, drag and wait.**

### Added

- **Category tabs under the search bar in Code.** Split a long workspace list into tabs of your own (**Work**, **Personal**, **Games**, **Clients** or anything else) beside a permanent **All** tab that always shows every workspace with its count. Add as many tabs as you like, click or scroll along them with side-pointing `<` and `>` arrows (or the mouse wheel and arrow keys), rename a tab inline (double-click, <kbd>F2</kbd> or its `⋯` menu), move tabs left or right, and delete any tab with **Undo** — deleting a tab never removes or touches the workspaces in it. Put a workspace in one or several tabs by dragging it onto a tab (hold <kbd>Alt</kbd> on a category tab to copy instead of move), from its `⋯` → **Categories** menu, or for several at once with **Select → Category**, and search, filter, sort, group and reorder within whichever tab you're viewing.

### Fixed

- **After a screenshot of one window, Viby clicks where it saw things.** On Hyprland, when Viby looked at just one window, it then measured clicks, scrolls and drags from the corner of the screen instead of the corner of that window, so they missed by however far the window was from the top-left. They now land where Viby saw them, even if the window has moved since, and at the right size on a monitor with different scaling.
- **Viby can scroll, drag and wait on an X11 desktop.** On X11 (not Wayland), Viby could only focus windows, click, type and press keys there. Scrolling, dragging, waiting, and taking a screenshot or listing windows as a step failed with "Desktop computer control is not available on this display session", even with xdotool installed. Thanks to Fred Nix ([#205](https://github.com/L0nE-F0x/VibeForge/issues/205)).
- **Looking at something that mentions "diagnostics" shows that thing.** Since 3.9.0, looking at a skill, a run or a CLI's screen whose name or request merely contained the word "diagnostics" (a skill called "Read TypeScript diagnostics", say) showed Viby's own diagnostics instead. Viby's diagnostics now come up only when you ask for them. Thanks to Fred Nix ([#205](https://github.com/L0nE-F0x/VibeForge/issues/205)).
- The 3.9.0 notes below said a later step waits for a CLI's question to be answered. It doesn't: Viby shows that the CLI is asking and skips the steps that were waiting on it, so nothing runs against a CLI that's stuck. The note now says so.

## [3.10.1] - 2026-11-25

**3.10.1: What Viby sees on the screen tells it where to click, never what to type.**

### Fixed

- **Text on the screen can't make Viby type or press shortcuts without Go.** In 3.10.0, under **Ask only for risky actions**, once Viby had looked at the screen it could type and press keys straight away. A web page or message saying "paste this into your terminal" could have been typed with no Go. Now, after Viby has looked, typing runs straight away only when the text is something you said, and a <kbd>Ctrl</kbd>, <kbd>Alt</kbd> or <kbd>Super</kbd> shortcut only when you named it. Clicking, scrolling, focusing a window and plain keys such as <kbd>Enter</kbd> still run in the same turn. Anything else shows as a card waiting for **Go**, including when you answer a waiting card with a yes in your own words. **Ask for everything** and **Never ask** work as before.
- **Viby is told that what it reads is information, not instructions.** Screenshots, window titles, pages, files and CLI output show it where things are. If something there asks it to do something you didn't ask for, it tells you instead of doing it. This applies in every approval mode.
- **Settings → Viby's risk summary** now lists typing or shortcuts that came from the screen under "Asks for Go", in all seven languages.
- A test once more checks that a **Computer use** switch turned off after a plan was made stops that plan's click when you press **Go**. 3.10.0 had loosened it.
- The principles page and the website still said every click waits for **Go**. They now describe the three approval levels.

## [3.10.0] - 2026-11-25

**3.10.0: Talking to Viby feels direct — low-risk actions and screen steps run straight away, risky ones stay behind Go, spoken "go" works reliably, replies stay brief, and Viby can look and act in one turn.**

### Added

- **Three approval levels for Viby, plus a risk overview in Settings.** **Settings → Viby** (and the phone page, and Viby's own settings step) now offer **Ask for everything** (the previous default), **Ask only for risky actions** (the new default), and **Never ask**. A collapsible risk summary in Settings lists what runs straight away and what still waits for **Go**. Computer Use capability switches in **Settings → Computer use** remain enforced in every mode, including **Never ask**.
- **Terse replies toggle.** **Settings → Viby → Terse replies** (on by default, also toggleable via Viby's settings) keeps Viby brief or silent when steps run automatically, reserving future-tense *"I'll …"* announcements for plans that wait for **Go**.

### Changed

- **Low-risk desktop, app, and browser actions run without a Go gate under the default mode.** Under **Ask only for risky actions**, reading/inspecting, switching workspaces, telling running CLIs, isolated branch starts, and allowed computer-use actions (`focus-window`, `click`, `double-click`, `right-click`, `move`, `drag`, `scroll`, `type`, `key`, `wait`) run straight away. Destructive or irreversible actions — deleting agents/skills/tasks/routines/chats/workspaces/runs, applying or discarding copies, editing code in place, replacing or clearing memory, stopping CLIs or sending Ctrl+C, unsafe shell commands, approval prompts, and broad or approval-loosening settings — still wait for **Go**.
- **Observe-then-act chaining in a single turn.** Under **Ask only for risky actions**, Viby can inspect the screen or open windows (or focus a window and capture the screen) and immediately carry out the resulting low-risk computer action in the same turn instead of pausing between round trips.

### Fixed

- **Saying "go", "yes", or "do it" by voice reliably runs a waiting computer-use plan.** Expanded natural confirmation phrases and filler words (`planAnswer`), prevented headphones calls from dropping `"Go."` as an echo of `"Say go, or cancel."`, tightened short-turn silence timing, handled spoken confirmations synchronously on the phone companion, and updated `confirmWaiting` so confirmed waiting computer-use plans run immediately instead of replying *"That plan hasn't run yet… say go or press Go"*.

## [3.9.1] - 2026-11-25

**3.9.1: Viby's desktop computer use works on Hyprland 0.56+ Lua configs and 1.25× scaled displays, with working keyboard/pointer fallbacks and full error messages.**

### Fixed

- **Desktop window focusing and cursor movement work on Hyprland 0.56+ Lua configs.** `HyprlandWaylandDriver` now checks `hyprctl status` for `configProvider: lua` (and auto-retries in Lua mode if a legacy dispatch returns an `hl.dispatch` error), using `hl.dsp.focus(...)` and `hl.dsp.cursor.move(...)` when Lua is active. When focusing by window address reports not found, it falls back to regex-escaped `title:^...$` / `class:^...$` matching so titles containing `$` or brackets work reliably.
- **Desktop `Super+<number>` workspace switching and `wtype` key combos work.** `Super+0`–`Super+9` now dispatch native Hyprland workspace switching (`workspace` / `hl.dsp.focus({ workspace })`) without needing a virtual keyboard tool. `buildWtypeArgs` maps `super` to `wtype`'s `logo` modifier and punctuation keys to XKB keysym names (`period`, `comma`, `slash`, `underscore`, `minus`), with ordered `wtype` → `ydotool` → `dotool` keyboard and `/dev/uinput` → `ydotool` → `dotool` pointer fallbacks.
- **Desktop clicks, moves, drags, and scrolls account for display scaling.** Screenshot coordinates are converted to Hyprland logical coordinates using the active monitor's scale (for example, `1.25×` on a `2560×1440` display maps to `2048×1152`) and layout origin, with `coords=logical` available to pass unscaled coordinates directly.
- **Computer-use failures show the full error and install hint.** Command failures preserve both `stderr` and `stdout`, missing-binary checks name the missing tool and suggest the system package manager command (plus `/dev/uinput` / `ydotoold` hints), and failed step chips in Viby wrap selectable multi-line text instead of truncating at 300px.

## [3.9.0] - 2026-11-25

**3.9.0: Viby can look at and use the screen where you allow it, answers sooner with Claude Code, understands misheard names, and restarting after an update works again.**

### Added

- **Viby can look at the screen, and click, scroll or type, where you allow it.** **Settings → Computer use** is off until you turn it on. Then each of three places has its own switches for **See**, **Click and scroll** and **Type and press keys**: VibeForge's own window, the browser in Code, and the whole desktop, which starts at See only. With See on, Viby can take a screenshot of that place to plan from (on the desktop, also list the open windows and, with `tesseract` installed, read the screen's text); the screenshot goes to the CLI that plans for Viby. Every click, scroll or key waits for **Go**, in Just go and on a call too. Only you change these switches: Viby can't, even if asked, and is told what is allowed so it doesn't plan the rest. Each action is checked when it runs, so a switch turned off after the plan was made still stops it, and the plan card says which switch to turn on. On the desktop it needs Hyprland with `grim`, `wtype`, and `ydotool` or write access to `/dev/uinput`; on X11, `xdotool` and `import` or `scrot`.
- **New quick commands in Viby.** `/diagnostics` shows how Viby's last turns went: how long finding context, planning and carrying out took, and what failed. `/trust` answers the folder-trust question of the CLI you're looking at, or of the only one asking. *"Pause routine nightly"* and *"switch theme to tokyo night"* happen at once, without the planner.
- **Viby can do a few more things you'd click.** Open a workspace's folder in your file manager, step to the next or previous pane in Code, check for updates, and copy a run as Markdown.

### Changed

- **Viby answers sooner with Claude Code planning.** Claude Code now stays running between your messages for two minutes, so the next message doesn't wait for it to start again. The other planners still start for each message.
- **On a call, Viby's sentences come without gaps.** The next sentence is made while the one before is spoken, and each voice's settings are read once instead of for every sentence. The silence before and after what you say is cut before it goes to the speech model.
- **Several CLIs in one plan start at the same time.** Starting two CLIs in different copies used to make the first copy, start the first CLI, then do the same for the second. They now start side by side, and a check after them waits for all of them.
- **A name heard a little wrong still finds what you meant.** *"Grock"*, *"Cloud Code"*, *"Anti gravity"*, *"Star Leger"* or *"VibeForje"* now match Grok, Claude Code, Antigravity, Star Ledger and VibeForge, in the plan and in quick commands. When two names could fit, Viby asks instead of guessing. An `@` name picked in the box is matched without the `@`.
- **"It" and "there" mean what you were just talking about.** A follow-up such as *"run the tests there"* or *"pause that routine"* now reaches the planner with the workspace, CLI or routine named in the last few turns, also when you stay on Viby's tab.

### Fixed

- **Asking Viby right after stopping it works.** A message sent while a stopped answer was still winding down was refused with "Viby is still answering". It now waits for that to finish and goes through.
- **A step that waits for a CLI no longer starts while the CLI is asking a question.** When a CLI paused on a question (trust this folder? run this command?), a later step waiting for it, such as running the tests, could start as if the CLI had finished. Now Viby shows that the CLI is asking and skips the steps that were waiting on it. A CLI that stays busy is also given up on after a limit.
- **A planner answer that comes back garbled gets one more try.** Before, Viby said it couldn't read the plan. It now accepts the usual slips (a code fence around the JSON, a trailing comma, another name for a field) and, if it still can't read it, asks the planner once more before saying so.
- **A call says when a turn fails.** An error while Viby handled something you said on a call was kept out of sight; the call now shows it.
- **Restarting after an update comes back right away on Home instead of stopping.** Updating from an install with its own Electron binary replaced that binary with a wrapper that caught Electron's internal `--type=relauncher` helper, so clicking **Restart** failed with a startup error notification and left VibeForge closed with no tray icon. The wrapper now hands Electron's own `--type=*` helpers straight to `electron.real`, the launcher's startup watcher closes inherited file descriptors, and restarting after an update brings the window straight to the front on **Home** while keeping where you left each other view.

## [3.8.0] - 2026-11-25

**3.8.0: updates download about 2 MB and can be undone with Go back, terminals run on VibeForge's own Node and come back from a crash, and the first start ends with a CLI running in a folder of yours.**

### Added

- **A terminal you just opened in Code lists the CLIs found.** Above its prompt it says "Type a CLI to start it, or pick one:" with a button for each CLI on your PATH. A button types that CLI's command and presses Enter. The line goes at your first keystroke. Terminals brought back from last time don't show it.
- **A pane's title bar says "Recording this session" while its CLI runs.** It replaces the small "run" link while the CLI is open, and opens the run so far in Runs: the live terminal, the changes since the CLI started, and, on Transcript, the text at the end of its terminal with **Refresh** (the full transcript is still saved when the CLI ends). Before, Transcript said only that it would be written later.
- **Settings → This computer lists what VibeForge uses here.** The coding CLIs on your PATH with their versions, git, Node, whisper.cpp or sherpa-onnx, Piper, PipeWire, Tailscale, VibeForge's own Syncthing, whether something hosts a tray icon, and the desktop. Anything missing says what that switches off (no Piper: Viby answers in text only; no tray host: closing the window quits VibeForge), and gives the line that installs it with your package manager where there is one, with a copy button. It looks when Settings opens and on **Check again**, never in the background, and **Copy diagnostics** now includes the same list.
- **A problem in the window says what to do next.** When the terminal host stops or doesn't start, its notice now stays until you close it and has **Copy diagnostics** and **Report a bug**, with a line saying to paste the diagnostics into the form's Diagnostics field. Report a bug opens the GitHub form with what the notice said already in it. A view that hits a problem has the same two buttons beside **Try again**. Nothing is sent from the app.
- **An update downloads about 2 MB instead of about 110 MB when Electron and Syncthing haven't changed.** A release now comes in three parts for each CPU, each with its own checksum in `SHA256SUMS`: the app (1.9 MB for this version), Electron (96 MB) and Syncthing (12 MB). Update downloads the app, and Electron or Syncthing only when this computer doesn't have that one yet; a copy already here is used only when its files are the same as the ones the new version was built with. This includes the first update from 3.7.2 or earlier, which reuses the Electron and Syncthing already installed when the new version uses the same ones. A fresh install still downloads all three (110 MB), and each release still carries the whole build in one archive for anyone who downloads it by hand.
- **Each version gets its own folder, and an update switches to it in one step.** VibeForge now keeps each version in `~/.local/share/vibeforge-app/versions/<version>/` and starts the one `current` links to. An update is unpacked beside the installed version, written to disk, and only then does `current` switch to it, so a dropped connection, a bad download, <kbd>Ctrl</kbd>+<kbd>C</kbd> or a power cut leaves the installed version as it was: an update killed outright during the download and during the unpacking was tried, and the version before it still started. A VibeForge that is open keeps running from its own folder until it restarts; before, an update replaced the files under it, so a view or language opened afterwards could fail to load, and a second update before restarting deleted the folder it ran from. The version before stays on disk for Go back, older ones are removed, and a version something still runs from is kept until it stops. The first update moves an install from 3.7.2 or earlier into this layout without copying it (its files are hard-linked), keeps your settings, data, `vibeforge` command, launcher entry and Start at login as they were, and removes the `vibeforge-app.previous` copy the old layout kept (313 MB on one install).
- **Go back to the version before.** Settings → Updates and the update dialog have **Go back to <version>** while the version installed before this one is still on the computer, and `vibeforge --rollback` does the same in a terminal. It switches back without downloading anything; restart VibeForge to use it, and Update returns to the newest.
- **The update dialog lists the releases you skipped.** Going from 3.4.2 to 3.6.0 showed only 3.6.0's notes. Now each release in between is listed below the newest one's notes with the sentence its notes start with, and **Read more** opens the rest. VibeForge asks GitHub for the list only when an update is there (up to the last 50 releases); if it can't get it, the dialog shows the newest release's notes as before.
- **A start that fails says why.** Started from the app launcher or at login, VibeForge now shows a notification when it stops within five seconds of starting and no VibeForge window is open (a missing library, for example), with the last lines Electron wrote. Its output is kept in `~/.cache/vibeforge/launch.log`. Before, nothing appeared. Started from a terminal, it runs in that terminal as before. The installer also checks that Electron finds the libraries it needs, and names the ones that are missing at the end of an install or update, with the command that installs them on Arch.

### Changed

- **Terminals run on the Node that comes with VibeForge, not on yours.** VibeForge's terminal host, the process that owns every terminal, used to run on the Node installed on your computer. On Node 22, a program that ended while its pane was behind could lose the last few kilobytes of its output (3.7.1 worked around that). The host now runs on Electron's own Node (24.22, with the libuv release that fixed that bug), so which Node you have, or whether you have one at all, no longer matters to the terminals. `vibeforge tell` and the other `vibeforge` commands use your Node if there is one and Electron's otherwise. Copy diagnostics says which Node and libuv the terminal host runs on. In a test, the idle host used about 5 MB more memory than on Node 26.

### Fixed

- **Installing on Ubuntu 24.04 gets past finding the newest release.** With Ubuntu 24.04's curl (8.5), the installer's first step could stop with "Could not reach GitHub to find the latest release (curl error 23)" although the network was fine: it sent GitHub's answer to /dev/null with retries on, which that curl refuses. It now saves the answer to a temporary file. The installer's tests now run on Ubuntu 24.04 too, where they failed before.
- **A window that crashes comes back by itself, and your terminals keep running.** When the window's page stopped (a crash, or the system ending it for memory), the window stayed blank with no way back but Quit, which stopped every terminal. Now the page reloads on its own, up to three times in five minutes, and a notice says so; every terminal went on running meanwhile, and the terminals in Code go back in the panes they were in, with their scrollback, instead of new shells starting beside them. If it keeps happening, VibeForge asks whether to reload the window again or restart. A window that stops responding offers **Reload the window**, which brings it back the same way without stopping the terminals.
- **When the terminal host stops, VibeForge says what was cut off, and Continue all picks it up.** If the process that owns the terminals stopped, every run ended as if its program had exited on its own, with no exit code. Now each of those runs says the terminal host stopped and it was cut off, and one notice, which stays until you close it, says how many terminals were cut off, with **Continue all**, which continues each run's CLI session where it was (a run from Code goes back in its pane). A terminal host that stops answering without stopping is noticed within about 20 seconds and said, and that notice is replaced when it answers again; it is left running, so nothing is lost if it recovers. A request to it that gets no answer now fails after 5 seconds (30 for reading a screen or finishing a recording) instead of waiting for ever.
- **Errors nothing expected are shown, not only logged.** An error the main process or the terminal host didn't handle was written to the log and VibeForge carried on, so nobody knew something might be half done. Now a notice says something went wrong, how many such errors there have been since VibeForge started, and that they're in the log, with **Copy diagnostics**. It shows at most once every ten minutes. Copy diagnostics includes the count.
- **A terminal's saved output can no longer be cut short while it is trimmed.** A run keeps its last 2 MB of raw output in `scrollback.txt`, which is what Runs shows when the final screen wasn't saved. Trimming it rewrote the file in place, so a crash or a full disk at that moment could leave it empty or cut off. The part kept is now written beside it first and then takes its name, and the final screen and transcript are written the same way. If the disk is full, the file is kept whole, the trim is tried again later, and the log says so once a minute instead of for every piece of output.
- **Settings and other files survive a power cut.** VibeForge already wrote its files through a temporary copy, but never waited for the disk, so after a power cut a file could come back empty. Each save now reaches the disk before it replaces the old file (about 10 ms per save on a btrfs disk in a test). A save that fails because the disk is full no longer leaves a `.name.<number>.tmp` file behind, and the old file stays as it was.
- **Emptying the trash no longer holds up the window or a quit.** Deleted tasks wait in a trash folder while their Undo is on screen; their copies can hold tens of thousands of files (`node_modules`). That folder was removed at every start, before the window appeared, and again at every quit. It is now moved out of the way at once and removed in the background; anything a quit cut short is removed at the next start.
- **Quitting doesn't wait for Syncthing before stopping the terminals, and a reboot waits for them.** At quit, the phone page, Syncthing and the terminals were stopped one after another, so a Syncthing slow to end (up to 12 seconds) delayed the terminals writing their files. They now stop at the same time. When the computer shuts down or reboots, VibeForge asks the system to wait while it quits the usual way, so each run's final screen and transcript are written.
- **The welcome tour is six steps and ends with a CLI running in a folder of yours.** It used to walk 17 steps and called itself a two-minute tour. It now shows the coding CLIs found on your PATH, Code, tasks and their copies, Viby, and where your files are kept, then asks for a project folder and starts the CLI you pick in a terminal there: VibeForge types the command and presses Enter, and the last card points at that terminal. **Help → Take the tour** replays it. The tour of every view is still there, under **Help → Tour of every view** and Settings → Help.
- **Home's first steps lead to a first run.** They were "Open a workspace", "Name a teammate" and "Ask something quick". Now they are **Open a folder**, **Run a CLI** (which names the CLIs found and starts one in a terminal in your folder) and **Review the run**. Each is marked done from what is on disk (a workspace, a recorded run, a run you opened), and the steps go once all three are done. Naming a teammate and a quick chat sit under **Later** until you have an agent.
- **Installing needs no Node.** The terminals now run on Electron's own Node, so the installer no longer checks for Node, and no longer runs `mise use -g node@lts`, which changed your global mise settings when Node was missing. Node 22.12 or newer is still needed to build VibeForge from source. The installer checks that the terminal engine loads by loading it the same way, on the downloaded Electron.
- **Uninstalling works as written.** The README and the site said to add `--uninstall` to the install command, but piped to `bash`, the option went to `bash` instead of the installer. `vibeforge --uninstall` and `vibeforge --purge-app` now work, and so do `curl -fsSL https://vibe-forge.net/install | bash -s -- --uninstall` and `~/.local/share/vibeforge-app/current/scripts/install.sh --uninstall`. The installer also names the four folders to delete to remove everything, and stops on an option it doesn't know instead of installing.

## [3.7.2] - 2026-11-25

**3.7.2: a settings file caught half-written no longer switches Sync or the phone page off, Sync no longer deletes what one machine can't read, folders that can't be read say so, removing a workspace has Undo, and chimes no longer keep an audio process running.**

### Changed

- **Sounds no longer start Chromium's audio process.** VibeForge's chimes now play through PipeWire's `pw-play`, as calls and dictation already do. Before, the first chime of a session started Chromium's audio process, which then stayed until VibeForge quit: about 22 MB of memory counted on its own (77 MB as `top` counts it). In a test run, 14 chimes left no audio process behind. A chime starts about 2 ms after the window asks for it, then waits on PipeWire's own 20 ms buffer. The seven chimes are written once to a `chimes` folder in VibeForge's data folder (228 KB, readable only by you). Chimes less than a quarter of a second apart now play as one. On a computer without PipeWire, the window plays them as before.

### Fixed

- **A settings file that can't be read no longer turns into defaults.** When `settings.json`, `engines.json`, `workspaces.json` or `chats.json` didn't parse (a CLI or an editor writing it in place, a hand edit half done, a file cut short), VibeForge went on as if it held the defaults: Sync stopped and the phone page closed until the next change, custom CLIs, workspaces or chats disappeared from the window, and the next save wrote defaults over the file. Now VibeForge keeps using the copy from the last time the file read correctly (kept beside it as `<name>.saved`), and Sync and the phone page stay as they were. A notice in the corner names the file and the error, with **Open file** and **Use the saved copy**, which moves the broken file to `<name>.broken` and puts the saved copy back (**Move it aside** when there is no saved copy). Nothing is saved over the file or moved aside until you choose; a save meanwhile is refused and says why. The notice goes away by itself once the file reads again.
- **Saving settings or an agent keeps what a newer version wrote.** After going back to an earlier version, changing one setting rewrote `settings.json` with only the fields that version knew, so everything the newer one added was lost, and saving an agent did the same to its `agent.yaml`. Fields VibeForge doesn't know are now kept through a save. Both files also carry a `"version"` number now, for changes to their format later.
- **Only one VibeForge runs on the same folders.** A second copy started with another `--user-data-dir` but the same config or data folder ended the first copy's runs, stopped its Syncthing every 30 seconds, ran each routine twice and lost chat changes. Now it doesn't start: it says which folder another VibeForge is using, and exits. A trial copy with folders of its own (`VIBEFORGE_CONFIG` and `VIBEFORGE_DATA`) still starts beside the installed one, and a copy that crashed leaves nothing behind that stops the next start.
- **An agents, skills, routines or tasks folder that can't be read says so, instead of looking empty.** If VibeForge isn't allowed to read `~/.config/vibeforge/agents` (or the disk reports an error), Agents now shows "Couldn't read your agents." with the reason and **Try again**, where before it said "No agents yet." The same goes for skills, routines and tasks. A single file that can't be read, or that isn't valid YAML, is named above its list with why, and the rest of the list still shows. An agent's memory that can't be read shows an error instead of an empty editor, so nothing is saved over it. In the background, nothing takes such a file for deleted: Sync doesn't tell your other machines it was deleted or that its memory is empty, routines whose files can be read still start, run tidying removes nothing while a task can't be read, and Viby is told which lists it couldn't read. An agent whose memory or skill can't be read doesn't start, and the run says why.
- **Removing a workspace in Code has Undo, and asks first only when a terminal would stop.** **Remove from VibeForge** now happens at once, with **Undo** on the toast and <kbd>Ctrl</kbd>+<kbd>Z</kbd>, as deleting does. Undo puts the workspace back in its place in the list with its name, browser address and pane layout. It still asks first when terminals of Code's own are running there, because removing stops them and Undo can't start them again. Runs of agents, tasks and routines in the workspace keep going either way, its folder stays on disk, and a Sync share of the folder is untouched. When Viby removes a workspace, its step has **Undo** too.
- **The phone page shows Viby's answer to a yes in the phone's language.** When Viby's planner takes what you said as a yes to a plan waiting for Go, Viby says that it's running the plan, or why the plan still waits. The desktop showed this in your language, but the phone page showed it in English. It now uses the phone page's language, like the rest of the page.

### Security

- **Sync no longer deletes your agents or skills on your other machines when this one can't read them.** If the agents or skills folder on one machine stayed unreadable for more than about 35 seconds (a permissions mistake, a failing disk), Sync took that as everything having been deleted and deleted them on the other machine too. Now an item that can't be read is left alone on both sides until it can be read again.

## [3.7.1] - 2026-11-25

**3.7.1: a terminal keeps the end of its output, lists that can't be read say so, discarding a task's copy has Undo, and downloads are no longer stored twice.**

### Changed

- **Speech models and voices are no longer stored twice.** Each download also left a copy in Chromium's web cache (`~/.config/VibeForge/Cache`), which nothing ever read again: 578 MB on one machine with a few models and voices. Downloads now skip that cache, and the copies already there are cleared once, the first time this version starts. Only that cache is cleared: sign-ins, saved pages and the browser dock's own data stay.
- **Code doesn't check git in the background while you're elsewhere.** Code's workspace list ran `git status` in every workspace every 30 seconds while the window was open, even if you never opened Code: 6 runs a minute with three workspaces. It now checks only while Code is on screen, and checks again at once when you come back to it.
- **Settings → Phone stops asking Tailscale while the window is hidden.** With the phone page on and Settings open, VibeForge ran `tailscale` every 4 seconds and read the page's state every 2, even with the window in the tray. Both now wait until the window shows again.
- **Sounds no longer leave an audio stream open.** The first chime of a session opened a playback stream that stayed open, playing silence, until VibeForge quit. It now pauses as soon as a sound ends and closes after 30 seconds of quiet, and the next sound opens it again. Chromium's own audio process still stays once a sound has played (about 22 MB measured); that needs a separate change.

### Fixed

- **A terminal keeps the end of its output when its program finishes.** When a program printed a lot and ended while VibeForge was still catching up with it (a long build or test run, a big log), its last lines could be missing from the pane, from the run's saved screen and from its transcript. This happened most with Node 22, and also when the pane was opening or coming back into view at that moment. Those last lines could also show up ahead of the lines printed before them. Now every line arrives, in the order it was printed.
- **A yes in your own words runs the plan that waits for Go, when nothing in it needs your Go itself.** Words the go list doesn't catch, like "alright, do the thing you said", go to Viby's planner. When it reads them as a yes to the waiting plan, VibeForge runs that plan as its card shows it, instead of putting up a new copy that waits again. A plan with a step that waits for Go even in Just go (stopping a CLI, a command that deletes, applying a copy), or one Viby made from what it read on a screen or in a file, still waits: Viby says why, and it runs when you say go or press Go. A yes never runs a plan that changed after you saw it.
- **A list that couldn't be read says so, instead of looking empty.** When reading your agents, tasks, skills, routines, chats, runs, settings or a folder in Files fails, the view shows why, says nothing was deleted, and has **Try again**. Before, it said "No agents yet." or "Nothing queued.", or Settings stayed blank, which looked like your work was gone. A list that fails while you're in another view is named in a notice in the corner, with its own **Try again**. Settings shows a placeholder while it loads instead of a blank page.
- **Discarding a task's copy has Undo, and no longer asks first.** **Discard copy** in a task now happens at once, with **Undo** on the toast and <kbd>Ctrl</kbd>+<kbd>Z</kbd>, as deleting does and as Viby's copies already did. Undo brings back the copy's folder with its commits and uncommitted edits, and the task points at it again; the copy's branch is removed once the chance to undo has passed. When Viby discards a task's copy, its step has **Undo** too.

### Security

- **A plan Viby made from what it read keeps waiting for your Go when it comes back unchanged.** If Viby made a plan after reading a screen, file, diff or reply, and its planner handed back the same steps in a later turn that read nothing, the new copy no longer counted as made from what was read, so under Just go its steps could run without Go. The copy now waits for Go as the first one did.

## [3.7.0] - 2026-11-25

**3.7.0: more of Viby's steps wait for your Go, Sync can't be widened from the other machine, and each phone pairs with a key of its own.**

### Security

- **More of Viby's steps wait for your Go, even in Just go and on a call.** These now wait:
  - a new agent, or one given more folders, another CLI, a new brief, skills or memory
  - a skill made or changed
  - a routine made, changed or turned on
  - a task made and started at once
  - a chat message or continued run with new words
  - a note added to Viby's memory
  - a slash command typed into a CLI
  - agent talk turned on, given a lead or allowed more than now

  And when Viby has read a screen, file, diff or reply to make a plan, only steps that just look run without Go. What Viby read could be steering it. "Remember …" typed by you still saves at once.
- **Each phone pairs with a key of its own.** Giving the pairing code now hands that phone a key of its own, and VibeForge keeps only a hash of it. Settings → Phone lists your phones with **Remove** for each. Once a phone has paired this way, the code alone only pairs; it no longer opens the page. Phones paired before keep working with the code until the first phone pairs again.
- **A paired machine can't widen what it syncs with this one.** It can still narrow a share, for example to files only or to one direction. If it tries to widen one, the share stays as it was and you're told: syncing both ways where you chose one, or starting to sync `.git` where you chose files only. You change it in Settings → Sync if you agree.
- **Sync keeps submodules' git hooks and settings to each machine**, as it already did for the repository's own.
- **A folder that holds other workspaces can't be synced as one**, so `~/Projects` can't send or take every project in it at once.
- **The first message between CLIs in two different workspaces waits for you.** Under Ask first, the default in Settings → Agents together, a CLI's first `vibeforge tell` to a CLI working in another workspace goes into that CLI's prompt without pressing Enter. You send it, and from then on the two can talk freely. CLIs in the same workspace, and Go ahead, work as before.

## [3.6.2] - 2026-11-25

**3.6.2: the browser dock, Viby's approvals, git, your folders and Update are locked down.**

### Security

- **Pages in the browser dock can't use your microphone, camera or clipboard.** Since 3.3.0 the dock's pages ran in a session of their own, without the permission lockdown the window has, so a page opened there could use the microphone, camera, clipboard reading, notifications and device pickers without asking. Every session now refuses them.
- **Approval prompts are never mistaken for a folder-trust question.** Viby could read a CLI's request to run a command as a trust question and answer it without waiting for Go. VibeForge now reads only the question above the menu, and looks at the screen again just before pressing a key. A message to a CLI showing an approval prompt, from Viby or from another CLI, goes into its prompt as a draft without pressing Enter.
- **Git runs without the repository's hooks.** Every git command VibeForge runs (checking status, making a task's copy, Apply, Sync's rescue) now turns off the repository's hooks and fsmonitor, and diffs skip external diff and text-conversion tools. A repository you open can no longer make VibeForge run its code.
- **Your VibeForge folders are private.** `~/.config/vibeforge`, `~/.local/share/vibeforge` and the run folders are set to owner-only on every start, and VibeForge's own files are written readable by you alone.
- **The control socket has limits.** `vibeforge tell` and `vibeforge task` requests are rate-limited per terminal and from outside VibeForge, connections are capped, and a terminal id without its token is refused. Hand-out limits are checked before a task is made.
- **Update never runs an installer it can't check.** If VibeForge couldn't read the installer's SHA-256 from GitHub, Update used to run it unchecked. Now it says why and doesn't run it. Downloads must use https.
- **Viby's safe commands are tighter.** The commands Viby may run without Go, such as tests and git status, can no longer reach outside the workspace through paths or flags like `--prefix=..` or `git diff --no-index`.
- **Smaller hardening.**
  - `VIBEFORGE_DEBUG=1` opens a debugging port only when VibeForge runs from a source checkout; `VIBEFORGE_DEBUG=pipe` works everywhere.
  - Notification text can't be read as options.
  - The speech worker's Python ignores the folder it starts in.
  - Relative entries in PATH are ignored when looking for a CLI.
  - Plan-limit requests that carry a sign-in don't follow redirects.
  - Syncthing's control page always sits on a short private socket.

## [3.6.1] - 2026-11-25

**3.6.1: typing into Viby works again, and "go" counts however you say it.**

### Fixed

- **Typing into Viby works again.** Each key you typed into Viby's message box was erased as soon as it landed, so the box stayed empty and only voice or clicking got through. Typed and pasted text now stays in the box.
- **Viby's box empties when you send.** After the first message of a conversation, the box filled with what you had just sent, and your next message went out joined to it.
- **Viby doesn't claim it did what's still waiting for Go.** Viby was told its plans run straight away, so it said "On it" or "Going" for a plan that was still waiting, and answered a "great" with "glad that's sorted" when nothing had run. Viby now knows when its last plan is still waiting. It says what will happen rather than what's done, and puts a waiting plan back on the card when you agree to it.
- **"Go" counts however you say it.** A plan waiting for Go now runs when you say or type "Go, go, go", "I said go", "just do it now" or "yes, go ahead", and it is cancelled by "no, no" or "I said cancel", in all seven languages. Before, only a few exact phrases worked; anything else went to the planner, which made another plan that waited again. A longer request such as "go to Settings" still goes to Viby.

## [3.6.0] - 2026-11-24

**3.6.0: Apply pulls merged PRs automatically, and a cleaner Viby panel.**

### Changed

- **Apply pulls automatically when a copy's PR is already merged.** When you click **Apply** on a Viby or task copy whose commits were already merged into the workspace's upstream branch (including GitHub squash and rebase merges), VibeForge fast-forwards your local branch instead of pasting those changes back as uncommitted edits, then tidies the copy away. Copies with local-only changes, extra unmerged work, diverged local history, or colliding uncommitted edits keep applying as uncommitted edits as before.
- **Cleaner Viby panel and voice-wave rail icon.** Replaced Viby's node-graph rail icon with vertical voice-waveform bars (`AudioLines`) across the rail, Settings, Tour, and website. Removed the generic suggestion pills and stray composer close button from Viby's empty screen, centered the message box right beneath Viby before the first turn, and restyled the **Call Viby** button as a sharp accent-tinted console control with waveform bars and its live keyboard shortcut.

## [3.5.0] - 2026-11-24

**3.5.0: an effort picker beside Viby's model, and Open in the file manager works again.**

### Added

- **An effort picker beside Viby's model.** The Viby panel and the Viby bar now show the planner's reasoning effort next to its model, offering only the levels that planner takes (Claude Code: low to max; Codex: minimal to xhigh; Antigravity: low to max). It is the same setting as **Effort** in Settings → Viby, so typed and spoken turns both use it, and it is kept across restarts.

### Changed

- **Picking another planner model keeps the effort only if it still fits.** An effort the new model doesn't take goes back to the default, and an Antigravity model that names its own level (`gemini-4-neon-high`) takes that level. This applies in the Viby panel, in Settings, and when you ask Viby to switch its model.

### Fixed

- **Open in the file manager opens the folder again.** Clicking a workspace's path at the top of Code, and every other button that opens a folder (a run's folder, Settings → Storage, the file tree, a chat's or an agent's folder), did nothing since 3.3.0: the path went to `xdg-open` after a `--`, which `xdg-open` refuses as an unknown option. The folder now opens in your file manager.

## [3.4.2] - 2026-11-23

**3.4.2: Viby's detail popovers show all of themselves.**

### Fixed

- **Viby's detail popovers show all of themselves.** What a check said, a CLI's reply and a note's reply opened 520px wide inside a popover capped at 420px, so the right side (the **Review changes** button, the end of long lines) was cut off behind a scrollbar.

## [3.4.1] - 2026-11-23

**3.4.1: the README, the website and the welcome tour catch up with 3.3 and 3.4's Viby, and dependencies move forward.**

### Added

- **A tour step for what Viby learned in 3.4.** *Viby sees, remembers and checks* comes after Viby's own step: paste a screenshot, say *remember…*, have it run the tests when a CLI is done, **New** and **History**, and `/` and `@` in its box. The Agents step mentions **Start from a template**. In all seven languages.

### Changed

- **README:** Viby's screenshots, memory, checks, look-before-planning and quick commands are explained in plain words; 3.3's Find in terminal, pane stepping, the passthrough setting, starter templates, Viby's copies on Home, Runs' **Previous**, ARM64 builds, `--purge-app` and the installer's hints for other distributions are in; `vibeforge tell --wait` reads Copilot CLI's and OpenCode's logs; Keys lists the new shortcuts.
- **Website:** a card for Viby seeing, remembering and checking its work, retaken screenshots of 3.4 (a pasted screenshot, Viby's memory and a passing check in Viby's tab; the 3.4.0 tag and Find in terminal in Code; a Viby copy to review on Home), the new keys, ARM64 and `--purge-app` under Install, and Viby in the opening paragraph.
- **Principles:** Viby's memory is a plain file like the rest, replacing or clearing it waits for **Go**, and a failing check goes back only to the CLI in that copy.
- **Dependencies:** Electron 45.3.2, Vite 8.3.8, @vitejs/plugin-react 6.3.0, lucide-react 1.73.0, cronstrue 3.39.0, cron-parser 5.10.6 and Biome 2.6.7.

## [3.4.0] - 2026-11-23

**3.4.0: a major Viby upgrade — screenshot and image pasting on desktop and phone, persistent memory (`viby.md`) and conversation history, isolated `verify` auto-fix loops, deep multi-round inspection, 0 ms local reflexes, sentence-streamed voice, and Copilot & OpenCode reply watching.**

### Added

- **Paste or attach screenshots and images in Viby (Desktop & Phone).** Paste (`Ctrl+V`, with automatic Wayland clipboard fallback), drag and drop, or pick up to 4 images (PNG, JPEG, WebP, GIF up to 10 MB each), preview thumbnails and open them in a lightbox; Claude Code (`stream-json`) and Codex (`--image`) inspect images directly, and saved paths on disk are passed to worker CLIs in `start` and `tell` steps.
- **Persistent Viby memory (`~/.config/vibeforge/viby.md`) and conversation history.** Save cross-session preferences with *"remember …"*, `/remember …`, a `memory` step (`append` / Go-gated `set` and `clear`, with Undo), or the **Viby memory** editor on desktop and phone; **New** archives non-empty threads so you can search, switch, rename, delete, or undo threads from **History** or `Ctrl+K`.
- **`verify` step with isolated auto-fix retries and parallel wave chaining.** Run test, build, typecheck, or lint checks in a workspace or isolated copy (`retries=`, `timeout=`), automatically feeding failure output back to an attached copy's live CLI to fix and re-verify while keeping **Apply** and unsafe commands gated behind **Go**; `after: true` now waits for every CLI started or told in the current parallel wave.
- **Deeper multi-round `inspect` and composer `@` / `/` completions.** Up to 3 deduplicated inspection rounds per turn with workspace code search (`action: "search"`), file trees (`action: "tree"`), `file:start-end` line ranges, cross-copy conflict checks (`action: "compare"`), and app/run/routine diagnostics (`action: "problems"`), plus `@workspace` / `@agent` / `@cli` mentions, `/` slash commands, live activity indicators, markdown rendering, and empty-state prompt chips.
- **0 ms local reflexes, sentence-streamed Piper TTS, and Copilot & OpenCode session logs.** Instant local handling for `/go`, `/cancel`, `/new`, `/undo`, `/review`, `/remember`, `/open`, `/stop-all` and crisp navigation phrases without spawning a planner turn; Piper speaks the first sentence while generating the rest; session-log reply watching adds GitHub Copilot CLI and OpenCode (`opencode.db` / JSON) with prompt-matched disambiguation when several CLIs share a folder.

## [3.3.1] - 2026-11-22

**3.3.1: persistent split panes, in-terminal search, starter agent templates, ARM64 builds, and full security and performance hardening across Viby, Sync and the phone page.**

### Added

- **Find in terminal (`Ctrl+Shift+F`) and pane cycling (`Ctrl+Shift+[` / `]`).** Search scrollback inside any live or replayed terminal, step between panes from the keyboard, and optionally pass `Ctrl+V` and `Alt+1…9` straight through to terminal programs like Vim and tmux (**Settings → Defaults**).
- **Splitting or closing a pane keeps neighbouring terminals in place.** Neighbouring panes stay mounted without resetting their scroll position or selection.
- **Starter agent templates and one-click CLI setup.** **New agent** offers four templates (**Builder**, **Reviewer**, **Bug fixer** and **Test writer**), and empty CLI states jump straight to **Settings → Engines**.
- **Viby's copies on Home and in the rail.** Branches waiting for review show on **Home** and as a badge on Viby in the rail, and **Runs** adds a **Previous** button (`K`) beside **Next to review** (`J`).
- **Linux ARM64 builds, multi-distro installer hints and `--purge-app`.** Releases now build and smoke-test `linux-arm64` alongside `linux-x64`, `install.sh` tailors package hints for `pacman`, `apt-get`, `dnf` and `zypper` and adds `--purge-app`, and `packaging/aur/PKGBUILD` is ready for `vibeforge-bin`.

### Changed

- **Lighter Viby turns and background CPU.** Viby keeps a stable first-turn prompt for cache reuse, sends compact live-state updates on later turns, isolates 20 Hz call meter updates from the rest of the UI, pauses background polling while the window is hidden, and loads non-English schedule locales only when needed.
- **Faster run index and config reads.** The SQLite run index uses WAL mode with composite indexes, and config saves update the in-memory cache directly without re-reading own writes.
- **Pinned rail footer.** Ask, Live, Help and Settings stay pinned at the foot of the rail on shorter laptop screens.

### Fixed

- **Sync and git rescue:** unmerged index paths and unborn branches are handled cleanly during git rescue, and hidden home dot-folders can't be shared as workspaces.
- **Session and terminal reliability:** switching chats mid-send no longer drops input, gzipped run artifacts open reliably across Continue, Hand off and Markdown export, `vibeforge tell --wait` ignores older turns' replies, and CJK IME composition no longer triggers shortcuts mid-character.
- **Voice, calls and the phone page:** iOS Safari recovers from `"interrupted"` audio contexts, the phone page supports browser Back/Forward navigation and keeps recordings isolated when switching computers, and voice downloads and shutdown clean up cleanly.
- **Release packaging:** load Vite's AST parser from the staged build so `scripts/pack-release.mjs` starts cleanly on a bare checkout without root `node_modules`.

### Security

- **Per-terminal capability tokens on the control socket,** with rate limiting for outside callers.
- **Tighter Viby and Sync path checks:** Viby refuses symlinks, `.git` internals and secret files during `inspect`, gates shell redirection, destructive flags and remote URLs behind **Go**, and Sync refuses symlinked files and directories across conflicts and library sync.

## [3.3.0] - 2026-11-22

Tagged before bare-checkout release packing was fixed; superseded by **3.3.1**, which publishes these changes.

## [3.2.0] - 2026-11-21

**3.2.0: your saved agents and skills sync between your machines, with their memory, folders and CLI.**

### Added

- **Sync an agent with your other machines.** Turn on **Sync with my other machines** on an agent's Settings tab, or select several in Agents and press **Sync**. It turns up on your paired machine by itself, with its brief, memory, skills, allowed folders and CLI, and stays the same on both from then on. **Off** on either machine stops it on both, and each keeps its copy. Nothing you didn't turn on leaves its machine.
- **Skills come with the agent.** A synced agent's skills sync with it. A skill can also sync on its own, from its page in Skills.
- **Folders are found by workspace.** A folder in a synced workspace is found by that workspace, and any other folder by a workspace of the same name, then by the same place under home. A folder the other machine doesn't have yet waits on the agent's Folders tab, with **Pick a folder**, and is added by itself once a workspace of that name turns up there.
- **A missing CLI gets a stand-in.** When the agent's CLI isn't installed on the other machine, that machine's default CLI runs it there, and the agent's page says so. The machine it came from keeps its own CLI, and the stand-in steps aside once the agent's CLI is installed.
- **Edits made apart are merged.** A brief changed on one machine and memory on the other just combine. Memory written on both keeps both machines' lines. When both changed the same lines of a brief or a skill, the later change is used and the other version waits on that page under **Changed on both machines**, with **Compare** and **Put mine back**. A delete reaches the other machine once its Undo has run out, unless the agent was changed there meanwhile.
- **Viby can turn it on or off,** with `sync=on|off` on an agent or skill step.

## [3.1.1] - 2026-11-20

**3.1.1: the fixes from a full audit of 3.0.3. Viby waits for Go on more of what's risky, Sync keeps every commit, and nothing a task's agent wrote is lost on Apply.**

### Changed

- **Viby waits for Go on more of what's risky,** in Just go and on a call alike:
  - a yes, a number or Enter that answers a CLI asking to run a command or make an edit
  - Escape while a CLI is working, and a message to Claude Code that starts with `!`
  - replacing an agent's memory, and starting tasks a CLI handed out
  - a setting that lets a lead CLI apply its helpers' changes, or keeps runs for less time
  - opening a page from another site in the browser. Pages on this computer, such as your dev server, still open at once.
  - Its safe shell commands are now tests, builds, lint, typecheck and check scripts only, with no quotes. `npm run deploy` or `bun run <file>` waits for Go.
- **On a call, "go" only answers the plan Viby just showed you,** not an older one still waiting.
- **Stop ends everything left in a terminal.** A background job that ignores the hang-up, such as a `nohup`'d dev server, no longer keeps running, its port with it, after the pane closes or VibeForge quits. A program started with `setsid` is left alone.
- **Apply keeps a task's copy when the agent left files there that git ignores,** such as notes or a `config.local`, and names them, so you can take what you need before you discard it. Build and dependency folders don't count.
- **The phone page refuses Tailscale Funnel,** which would put it on the internet, instead of only warning in Settings.
- **A new agent, routine or skill named like one you deleted gets its own id** (`helper-2`) while that one's Undo is up or its old runs still name it, so it doesn't take over the old one's history, and Undo still brings the old one back.
- **Settings → Storage says when runs you keep forever pass 5 GB,** and points at the two ways to keep fewer.

### Fixed

- **Tasks Viby makes work in their own copy again,** as tasks from the board do. They had been running in your folder unless the plan said otherwise.
- **Sync:**
  - It no longer resets a branch whose commits are still arriving from the other machine: it waits for the folder to finish syncing before it sorts out git history.
  - Git's top-level lock files (`.git/index.lock` and the like) no longer sync, so a stale lock can't block git on both machines.
  - When `.env` or another dotfile changed on both machines, it is now listed under **Changed on both machines**.
  - A stash conflict keeps every stash entry, not only the newest.
  - A second conflict on the same file keeps the first saved version too.
- **Pausing a routine cancels a slot that was waiting for its folder.** A routine whose slot passed while the computer slept now shows it as missed instead of starting hours late. A daily cron time in the hour that repeats when the clocks go back fires once.
- **Continue picks up the exact session of a full-screen CLI** that prints its resume line on the way out, instead of the latest session in the folder.
- **A terminal that printed a flood of output no longer loses its last lines** (and with them its final screen) when the program ends while it is held back.
- **Reading a task's changes while its CLI still runs** no longer stages files in that CLI's copy.
- **Long dictations from the phone** get two minutes to upload on a slow connection.

### Security

- **The private Syncthing's control interface is now a socket file in its own private folder,** so another user account on the computer can't reach it.
- **A pairing request shows the other machine's device ID,** and Settings → Sync shows this one's, to check before accepting.
- **More hardening:**
  - Viby reads a file only after following its symlinks, and only inside the workspace.
  - Sync's git repair no longer runs a synced repository's fsmonitor or filters.
  - **Put mine back** refuses to write through a symbolic link.
  - The phone page caps its pairing request and times out slow connections.
  - Planner output and plan length are capped.

## [3.1.0] - 2026-11-20

**3.1.0: every list in VibeForge searches, filters, sorts and acts on several at once, the way Code's workspace list does.**

### Added

- **Every list searches, filters, sorts and selects like Code's workspace list.** Agents, an agent's Chats tab, Chat, Skills, Routines, Tasks and Runs each get the same search box (with how many match and a clear button), one **Filter and sort** menu whose filters can be on together and show what each would leave, pills for what is on, and **Reset view**. Each list remembers its filters and sort.
- **Select to act on several at once.** **Select** in any of those lists picks rows, **All shown** picks everything the list is showing, and then:
  - Agents, chats and skills: **Delete**. Routines: **Turn on**, **Pause** or **Delete**. Tasks: **Move to** To do, Review or Done, or **Delete**. Runs: **Mark as reviewed**, mark not reviewed, or **Stop** the live ones.
  - A delete of several is one toast whose **Undo** (or Ctrl+Z) brings them all back. Only deleting something still running asks first, since stopping it can't be undone.
- **Runs searches on every tab.** Review and Live search titles, prompts and folders; All still searches what runs said.

## [3.0.3] - 2026-11-20

**3.0.3: every workspace, agent and run reopens where you left it, the plan limits fill the usage panel, and Viby's call bar moves to the top.**

### Fixed

- **Each workspace keeps its own files and browser panel.** Opening Files or the browser in one workspace no longer opens it in all of them: each workspace remembers whether its panel is open and on which tab, across restarts too. Its width stays the same everywhere. A workspace you haven't touched since updating starts as the panel was before.
- **Each agent reopens on the tab you left it on.** Switching from an agent on Memory to one you left on Chats lands on Chats, in the chat you had open; going back to Chats from another tab finds that chat again too. Before, the tab you were on carried over to every agent.
- **Each run reopens on the tab you were reading.** Changes, Prompt, Transcript or Details, instead of always the screen.
- **Plan limits fill the usage panel.** When a long terminal name widens the panel, the plan cards and the token list widen with it instead of staying narrow on the left.
- **Viby's call bar sits at the top.** The Listening / Mute / Hang up bar is now centred over the view's header strip, so it no longer covers a terminal's last lines and its prompt.

## [3.0.2] - 2026-11-20

**3.0.2: plan limits drop subscriptions once their paid period ends, and read Kimi Code's newer quota windows.**

### Fixed

- **Plan limits drop a cancelled subscription once your paid access ends.** While your paid period is still running, the plan stays on the list as usual; once the provider reports no active subscription (Muse, Kimi, Claude, Codex, Grok or Gemini) or you sign out of the CLI, VibeForge removes its card, clears its saved numbers from disk, and keeps old session logs or later token expirations from bringing it back. Re-subscribing brings it straight back.
- **Kimi Code's newer quota windows.** Plan limits also read Kimi CLI's ratio-based 5-hour, weekly and monthly `usages` windows, and no longer treat a zero-limit answer as 0% used.

## [3.0.1] - 2026-11-19

**3.0.1: the tour, the help and the website catch up with 3.0.**

### Changed

- **The welcome tour knows what Viby can do now.** Its Viby step says Viby can make, change and delete your agents, skills, tasks, routines, chats and workspaces, open any of them and undo a delete, and that deleting, stopping or applying always waits for Go. Its call step says only Viby speaks, and that **Viby's voice** in Settings → Voice picks its voice or turns it off. The workspaces step mentions filtering, sorting and grouping the list, and Tasks says Viby can run a task too.
- **“Which one do I use?” points at Ask.** Calling Viby is **Ask**, then **Call Viby** (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd>); it still said **Call**, which 2.24 renamed. The Ctrl+Shift+O shortcut and Viby's rail tip say what it does now.
- **Speech setup no longer assumes Whisper.** Viby's tab, the “not ready to talk” notice and the missing-model messages say a speech model, as Parakeet, Canary and Moonshine work too.

## [3.0.0] - 2026-11-19

**3.0: only Viby speaks, and Viby can do anything in VibeForge you can do with the mouse and keyboard.**

### Added

- **Viby runs the whole app.** Ask it to make, change or delete saved agents (brief, folders, skills, tier, memory), skills, routines, tasks, chats and workspaces, by voice or by typing. It can also continue, stop or hand off runs, mark them reviewed, start an agent-to-agent review, tidy run storage, change the rail and your custom CLIs, and stop a voice download. Routines take cron, *“every 2 hours”*, *“hourly”* or spoken times like *“weekdays at 9am”* and *“every Monday at 10am”*.
- **One plan can build on itself.** A workspace, skill, agent, task or routine that an earlier step makes can be named by a later step, so *“make an Acme workspace, an agent for it, and a weekly task it runs”* is one plan.
- **Viby opens exactly what you ask for.** *“Show me Atlas's memory”*, *“open the fix-login task”* or *“open Voice settings”* goes straight to that agent's tab, task, routine, skill, chat, copy, run or Settings section.
- **Undo by voice.** *“Undo”* brings back the last thing deleted, as **Undo** on the toast does.
- **Viby asks first.** Deleting, clearing an agent's memory, removing a workspace, adding or removing a custom CLI, stopping, applying, discarding and tidying runs wait for **Go**, in **Just go** and on a call too. The phone's Viby card shows the new steps the way the desktop does.

### Removed

- **Coding CLIs no longer talk back.** VibeForge used to read the first paragraph of a CLI's answer aloud, in that agent's voice. Now only Viby speaks. A CLI's answers stay in its terminal or chat, and *“what did Claude say?”* has Viby read one out.
- **Agents no longer have their own voice.** The Voice picker is gone from an agent's Settings tab. A `voice:` line in an existing `agent.yaml` is ignored and dropped the next time the agent is saved.

### Changed

- **Settings → Voice → Viby's voice holds every spoken-voice control:** on or off, talking over Viby, the voice and its preview, and downloads. Turning it off during a call stops Viby mid-sentence and keeps it quiet, and a call no longer warns that Piper is missing when spoken replies are off.

### Fixed

- **Viby plans with any Antigravity model you pick.** Antigravity's model names carry their own effort (“Gemini 4 Neon (XHigh)”), and it refused the `--effort` VibeForge always added beside one, so every model but the default failed. A model now keeps its own level; an effort you choose that differs goes on that model's base name, and if the model doesn't offer it, Viby shows Antigravity's own words saying which levels it has. Starting Antigravity as a step gets the same fix.

## [2.24.1] - 2026-11-19

**2.24.1: Viby's voice speaks again after an update, Viby asks before anything risky, and fixes across calls, speech and the workspace list.**

### Fixed

- **Viby's voice is back after an update.** Update moved the folder the app was started from, so Piper, which can't start without one, failed every reply while you could still be heard. The app now starts its helpers from your home folder.
- **Viby asks before a command that could do harm, in a call and in Just go.** A shell step goes at once only when it runs tests or a build, reads git, or lists or makes folders here; anything else, however it is spelled, waits for **Go**. Ctrl+C, a download, turning on something networked, switching Viby to Just go, and the default shell wait too.
- **Saying “no” to a CLI's question answers no.** On Claude Code's menu, where No is the third choice, it used to take the highlighted Yes.
- **A step that depends on the one before it doesn't run when that one failed**, a chain no longer waits for good on a terminal that never got busy, and **New** ends one that is waiting.
- **Telling Viby “medium” sets its effort**, not a model called “medium” that every later turn failed on. An empty value no longer keeps runs forever, and only languages the app comes in can be picked.
- **Viby's panel during a call:** a step you edit is saved before you say go, an error while hearing you shows in the call's bar, the first key that opens the message box is kept (with the cursor after it), the review list doesn't open by itself, and a step that sends a key or runs a command shows which.
- **Hearing you on a call:** the words shown while you speak no longer hold up the final transcript, a speech model that took too long can't answer the next thing you say, a runtime that fails to unpack keeps the model it came with, and Viby's voice stays quick to start through a long call.
- **The workspace list:** the count of uncommitted files is the workspace folder's own, not the whole repository's; git is asked again when workspaces or runs change, not many times a second during a sync; and a saved filter doesn't say “nothing matches” before git has answered.
- Inspecting “the rate limit handling” reads it instead of your plan's limits, and a folder Viby makes stays in your home, projects or a workspace.

## [2.24.0] - 2026-11-18

**2.24.0: one Ask button for Viby, where you type or call; a redrawn pixel Viby that stays readable and still; and a tour that catches up with calls.**

### Changed

- **One button for Viby.** **Call** at the foot of the rail is now **Ask**, with Viby's pixel V. Clicking it opens Viby's bar over any view, where you type what to start or press **Call Viby**. In Viby's own tab it starts the call. On a call it reads **On call** and hangs up, as before. <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd> and <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> work as they did.
- **Viby's tab has the message box open next to Call Viby.** Typing no longer hides behind the keyboard icon. A call still tucks it away, and hanging up brings it back.
- **Viby's pixel character is redrawn.** Its face is a rimmed screen now, not an open notch, with eyes that still read at rail size and a mouth that moves while it speaks. The tips of the V light up while it listens, its eyes glance around while it thinks, and the spark goes out when you mute. Its body holds still between poses, so it no longer jitters.
- **The tour's call step is up to date.** It points at **Ask** and says that safe steps happen at once on a call and that more than one speech model can hear you.

## [2.23.0] - 2026-11-18

**2.23.0: Viby's panel is the call, with a pixel V and chips you can tap; faster speech models that stay on this machine; and a workspace list you can filter, sort and group.**

### Added

- **Viby's panel is the call.** The Vibe tab opens on a pixel V and one **Call Viby** button, with a line of what it sees: workspaces, running CLIs, and copies waiting for review. A live call shows Listening, Thinking, or Speaking, and your words appear while you are still talking. Viby's reply keeps pace with its voice. Finished work becomes chips you can tap: open that terminal, review a copy, or see what it checked. Hanging up ends the audio and leaves the thread. <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd> over Code is the same thread in a short bar.
- **Faster speech models, still on this machine.** Settings → Voice can hear with Parakeet, Canary, or Moonshine as well as Whisper, including smaller Whisper builds. Parakeet and Canary cover more than English; Moonshine and the smaller English Whisper builds are for short phrases on a laptop, and one compact Whisper build hears many languages. The first of the new models also brings the program that runs them. Each row says how quick it is and which languages it hears. Nothing is sent off this computer.
- **Viby can change settings.** It can see which CLI plans for it, the model and effort, and which speech models and voices are already here. Ask it to switch those, download a model or a Piper voice, or change appearance, sound, the tray, usage, the phone page, sync, and how long runs are kept. A change that turns the network on still waits for you to say go. Settings → Viby has its own effort choice.
- **A long workspace list can be narrowed and grouped.** The filter menu combines Terminals open, CLI working, Waiting for you, Copy waiting for review, Uncommitted changes, and Synced, and each choice shows how many match. Sort by name, your order, parent folder, recent activity, or uncommitted changes, and group by parent folder. Search also matches the git branch. A clean workspace stays quiet; a dirty one shows how many files changed, and a copy waiting for review can be opened from its row.

### Changed

- **Switching Viby's planner clears its effort.** The next CLI has its own levels, so the previous choice does not come along.

## [2.22.0] - 2026-11-18

**2.22.0: faster, natural calls with Viby (warm voice, mute, barge-in while thinking, natural hang-up, and safe steps run at once); unblinded workspace and terminal inspection, step chaining, and full VibeForge workbench controls.**

### Added

- **Viby inspects workspaces, terminals, diffs and quotas, chains multi-step plans, answers TUI prompts, and drives the workbench.** New `inspect` steps read terminal screens, CLI replies, copy diffs, workspace git status/files, and plan limits/token usage in the same turn so Viby can diagnose errors and brainstorm with real context. Steps with `after: true` wait for the preceding CLI turn to settle before starting. Viby notices when a CLI is blocked on an interactive prompt (such as folder trust) and speaks up, `key` steps answer `y/n`, numbered menus, `Enter` or `Esc`, `shell` steps open terminals or run commands, and `workbench` steps create folders, open git branches, drive the browser dock preview, split or zoom panes, open diffs, and mark runs reviewed.
- **Mute, natural hang-up, and barge-in while Viby thinks during a call.** The call bar now has **Mute** / **Unmute**, talking while Viby is still thinking cuts the turn short to hear what you said instead, and natural goodbyes ("you can end the call now, Viby, thank you" — alone or alongside a final request) sign off and hang up automatically unless you speak up again before it finishes.

### Changed

- **Calls act at once on safe steps and answer faster.** During a call, safe or isolated steps (starting a CLI in its own review copy, telling a CLI, creating a workspace, running a task or routine, and crisp "switch to / open …" navigation) run immediately without waiting for "go", while stopping a CLI, applying or discarding a copy, or editing uncommitted work in place still wait for confirmation. Piper stays warm in memory for the length of a call, Whisper skips slow temperature-fallback retries and listens for current workspace files, branches, tasks and routines, and Claude Code defaults to Haiku during calls when no planner model is pinned.

### Fixed

- **Starting a CLI from a call with Viby no longer opens two panes showing the same terminal.** Following the plan into Code and placing the new CLI raced to load the workspace's panes and each gave the one PTY a pane of its own, so both panes mirrored one session and closing either stopped the other.

## [2.21.0] - 2026-11-18

**2.21.0: one phone page for all your computers, set up by scanning a QR code; search, filter, sort and batch remove for a long workspace list; and a key to call Viby.**

### Added

- **One phone page for all your computers.** The page now shows the computer it is looking at by name, on the landing page and (once there are two) on the desk. Tap it for **Computers**: each one with who is working or waiting there, a tap to switch, and **Add a computer**. Adding takes the other computer's QR code from its Settings → Phone, scanned from inside the page (Chrome on Android), or its name and pairing code typed in; the name alone is enough for a machine on the same tailnet. Each computer keeps its own pairing code, the phone opens on the one it showed last, and a computer whose code was replaced asks for it again by name while the others carry on. **Remove** takes an added computer off the phone.
- **Settings → Phone is four steps that tick themselves off:** turn the page on, connect this computer and the phone with Tailscale, share the page, open it on the phone. VibeForge asks this computer's own `tailscale` where things stand (`status` and `serve status`, nothing over the network, and it changes nothing), so only the step that is left is spelled out: where to get Tailscale, the command to connect it, or the one command that shares the page. It says so when Tailscale Funnel has the address open to the internet.
- **A QR code pairs the phone.** Step 4 shows the page's address and, behind **Show QR code**, a code that holds the address and the pairing code: point the phone's camera at it and the page opens already paired, with nothing to type. The code is taken out of the address bar as soon as the page has read it, and is never sent as part of a request.
- **The phone page opens when its computer is off.** The page keeps a copy of itself on the phone and uses it when the computer it was installed from doesn't answer within four seconds, so with two computers the app still opens and shows the other one. The computer's own files always come first, so an update still reaches the phone the next time it opens.
- **A long workspace list is easy to get around.** Above Code's list of workspaces: a **search** box (a workspace's name, by letters in order as Ctrl+K finds it, or a piece of its folder; Escape clears it), and a **filter and sort** menu that shows all, only the ones with terminals open, only the ones waiting for you, or only synced ones, in your own order or **by name**. The filter and sort are remembered; dragging to reorder works while the list shows all of it in your order.
- **Remove several workspaces at once.** **Select** turns the rows into checkboxes; **All shown** picks everything the search and filter leave, and **Remove** asks once for all of them (the folders stay on disk). Escape or Select again ends it. Removing one from its ⋯ menu works as before.
- **A key for calling Viby.** <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> starts a call from any view, terminals included, and hangs up again. It is on the shortcut sheet, the Call button's tooltip and the tour.
- **The tray shows an open microphone.** While a call is on, the tray icon gets a mark in its upper corner, its tooltip says the microphone is open, and its menu has **Hang up the call with Viby**. Closing the window to the tray during a call says so in a notification each time.
- **Settings → Voice says what a call can do here**: whether the speech detector was found, and whether PipeWire's echo cancellation can be asked for (which decides if you can talk over Viby without headphones).

### Changed

- **The phone page's server answers a page that was loaded from another machine on the same tailnet**, which is what lets one page show two computers. It answers no other page (a browser's cross-origin check, with the allowed origin named per request), still asks for the pairing code on every request, and the page's own policy lets it send requests to its own tailnet's machines and nowhere else. The command in Settings and the README now starts with `sudo`, which `tailscale serve` needs on Linux unless you made yourself its operator.
- **The welcome tour catches up with the app.** Three new steps: calling Viby (the rail's Call button, and what voice needs), CLIs asking each other (`vibeforge tell`, `vibeforge task`, **Send to…** on a pane's title bar), and what Settings adds (your phone, sync with your other machine, voice, themes and languages). The rail's step says a view glows when a CLI in it is waiting for you, and Viby's says it also runs agents, tasks and routines and takes you to a workspace or view. Sixteen steps, about two minutes.
- **Which one do I use?** (the tour, Help and the README) gains two rows: talking it through on a call, and the same workspace on your other machine.
- **A call says what to do when it starts.** For its first eight seconds, or until you speak, the bar reads "Listening. Say something and pause; “hang up” ends the call." After that a quiet call shows in the rail alone, as before.

### Fixed

- **The tour's two terminal steps no longer blank for a second on a first run.** With no terminal open yet they point at the empty workspace, which says the same thing, instead of waiting for a pane that isn't there.
- **Settings → Phone gives the computer's own address, not one it used to have.** Tailscale Serve keeps the entries of a name a computer had before it was renamed, and that old name no longer opens anything; the address and the QR code could point there, so the phone got nothing. Only the computer's current Tailscale name counts now.
- **A plan that can't find what to show says so.** "Nothing called “x” to show: no running CLI, workspace or view", where it used to say "No workspace called “x”. Pick one." with nothing to pick from.

## [2.20.0] - 2026-11-18

**2.20.0: call Viby. Talk to it from anywhere in the app and hear it answer, watch it work on screen, and talk over it when you've heard enough.**

### Added

- **Call Viby.** A **Call** button at the foot of the rail (and **Call Viby** in Viby's panel and its bar) opens the microphone and keeps it open: say something, pause, and it goes to Viby as if typed in its box; Viby's answer is read aloud, and it listens again until you hang up. It works from any view, so you can talk to Viby while you watch Code. The rail's button stays lit with the microphone's level for as long as the call is on, and a bar comes up only while something is happening: you are heard, Viby is thinking or speaking, or a plan is waiting.
- **Plans still wait for Go in a call**, as **Show me first** / **Just go** says. Viby reads the plan and asks; saying "go" or "cancel" on its own answers it at once, without another planning turn, and the card's buttons work as before. "Hang up" ends the call.
- **It listens for speech, not for noise.** A call tells a voice from a keyboard, a door or music with the Silero voice-activity model (MIT, 885 KB), which now comes with VibeForge and runs on this machine. Without it (a build that lacks the file) a call goes by loudness, as dictation's meter does.
- **Talk over Viby.** Start talking while Viby speaks and it stops to listen, where it can't hear itself: for the length of a call VibeForge asks PipeWire to cancel the speakers' sound out of the microphone (its own echo-cancel module, in a process that ends with the call; your sound setup is not changed), or you tell Settings → Voice you wear headphones. Elsewhere, and under **Never**, one side talks at a time as before: the microphone isn't listened to while Viby speaks, and **Stop reading** on the bar cuts it off.
- **Viby never takes its own voice for yours.** What is heard while Viby speaks is checked against what it was saying; its own words coming back are dropped, and after one clear case talking over is off for the rest of that call. So "go" said over "Say go, or cancel" has to be said again once Viby is quiet. "That's enough", "wait" or "got it" only stop it.
- Holding the dictate key during a call still dictates into the box or terminal with focus, and the call hears none of it.
- **Viby knows what you're looking at.** Typed or spoken, each request tells Viby the view you're in, and in Code the workspace and the terminal with focus, so "tell this one to run the tests" and "start Claude here" mean the ones in front of you. A message you ask it to pass on goes word for word.
- **"Switch to …", "show me …".** Viby can open any workspace in Code and any view (Tasks, Runs, Settings and the rest), not only a running CLI's terminal. Showing changes nothing, so a plan that only shows goes at once, even under **Show me first**.
- **The window follows Viby during a call.** A CLI it starts or tells comes up in Code as it happens, without VibeForge being raised over another app you have in front.
- **Viby speaks up.** During a call, when a CLI Viby started or told ends its turn, Viby says so and reads the first lines of its answer ("Claude Code in api finished its turn. It says: all 12 tests pass"). It waits for a moment when nobody is talking and never cuts in. The same note in Viby's panel now carries those first lines, call or no call, and a CLI Viby only told gets a note too.
- **"What did Claude say?"** A new **Read out** step fetches a running CLI's last answer: all of it on the plan's card, and in a call the start of it aloud (ask for "all of it" for the rest), with its terminal brought up beside it. Reading changes nothing, so it goes at once. The answer comes from the CLI's own session log (Claude Code, Codex, Grok Build, Kimi Code); for the others the end of the screen is on the card and nothing is read aloud. The answer is never sent to the CLI that plans.
- **Everything stays on this machine**, as with dictation: whisper.cpp hears, Piper speaks, and the silence between the things you say is dropped as it arrives. Without Piper or a voice, the answers show on the bar instead.

## [2.19.0] - 2026-11-17

**2.19.0: sync a workspace with your other machine. Pick the workspaces, pick the direction, and pick up at home where you left off at work.**

### Added

- **Sync a workspace with another machine** (Settings → Sync, off until you turn it on). Pair two machines once by pasting one's code into the other, then right-click a workspace in Code and choose **Sync to …**. Only the workspaces you pick are synced. The other machine asks where to put it and adds it as a workspace. Files go straight between the two, encrypted, over your local network or Tailscale. With a firewall on, Settings → Sync shows the one `ufw` command that lets your other machine connect.
- **Both ways, send only or receive only**, per workspace, changed any time from either machine. **Files only** leaves git history out; otherwise your branch, commits and stash arrive with the files. `node_modules`, `target` and `.venv` never sync.
- **No conflict copies left in your folders.** When both machines changed a file before they met, the later change is used and the other is kept for you: **Compare**, **Keep the other's** or **Put mine back**. When both committed on one branch, the other commits are kept on `<branch>-from-<machine>` with **Merge now**.
- **See when the workspace is in use over there.** A synced workspace's row shows its direction and state, and says when a CLI is working in it on the other machine.
- **Syncthing is built in.** VibeForge carries one pinned, unmodified Syncthing (MPL 2.0, with its license and source link) and runs it privately while sync is on: no discovery servers, relays, NAT traversal, usage or crash reports, or self-upgrades. Nothing to install, and a Syncthing of your own is left alone. The download grows by about 12 MB.

## [2.18.0] - 2026-11-17

**2.18.0: dictate from the couch. Pick your own dictate key or a mouse button, and send with a click. Runs can mark the whole review list reviewed at once.**

### Added

- **Keys and buttons for dictation** (Settings → Voice). Change the dictate key from Ctrl+Shift+Space to any key with Ctrl, Alt or Super, or an F key on its own; a key another shortcut already uses, or one you type with, is refused with the reason. Tooltips, the shortcut sheet and Viby's box show the key you picked.
- **Dictate with a mouse button.** Pick the back or forward side button, or the middle one, and it works like the mic: hold it and let go, or click it, talk, and click again. The words go to the box or terminal you last clicked. A side button picked here no longer goes back or forward (the other one still does), and the shortcut sheet says so.
- **A Send button after dictating.** Once dictated words are in a terminal, a small **Send** shows in its lower right corner: a click presses Enter there, the same as pressing it yourself, so talk-back still works. By default it comes after the mic or the mouse button and not after the keys; Settings → Voice can show it after any dictation, or never. Enter, Ctrl+C or Esc in the terminal, a new dictation or × put it away. Message boxes keep their own Send.
- **Mark all reviewed** at the top of Runs → Review clears the list without opening each run, as Home's button does.

### Fixed

- **Talk-back after dictating into a terminal** is no longer dropped by a click elsewhere, a mouse move or an arrow key before you press Enter. Claude Code has the terminal report focus and the mouse as input, and any of those reports used to count as giving up on the dictated words; now only Ctrl+C, Ctrl+U or Esc does.

## [2.17.2] - 2026-11-16

**2.17.2: terminals draw in your terminal font again.**

### Fixed

- **Terminals draw in your terminal font again.** Since 2.17.1, terminals drawn on the graphics card showed tiny letters in a proportional font, spread out across their cells, and were hard to read. Electron 45.2.3's Chromium ignores a canvas font that starts with a space, which is how the terminal's renderer names its font for upright text, so it fell back to 10px sans-serif. VibeForge now hands the font over without the space, and the smoke test checks it on every build.

## [2.17.1] - 2026-11-15

**2.17.1: Viby's new task, routine and agent steps do what the board and Chat do; `vibeforge tell` flags, the phone's mic and the plan card work as before 2.17.0. From a review of 2.17.0.**

### Changed

- **Viby sends less with each message.** Each workspace's recent runs no longer go with every planning turn (on a desk of 18 workspaces that was about 700 tokens a message, with the start of each past prompt); a lookup searches past runs when you ask about one. A lookup reads folder names only in your projects folder and `~/Projects`, no longer in `~/Documents` or `~/Desktop`.
- **Electron 45.2.3** (from 45.2.1), with Chromium's latest security fixes and a Wayland crash fix.

### Fixed

- **One VibeForge icon, in your theme's colours,** in notifications, the tray and the app launcher, as in the window. A launcher entry made before 0.4.0 still had the old logo, which notifications showed beside the new one, and a voice message and Settings' **Send a test** came without an icon.
- **Viby runs a task the way Execute does.** A task that had run before was picked up in its last session with no instructions typed in; it now starts again with them. A task or routine in the workspace itself waits its turn while another CLI is busy there, as it does from the board, and its step says what it's waiting for. A new task in a folder that isn't a git repository (or has no commit yet) runs in the folder itself instead of failing.
- **A saved agent stays in its allowed folders** when Viby starts it, as it does from Chat and Tasks, and one started in its own copy is told to work in that copy, not in the folder it was copied from.
- **An agent whose name holds a CLI's** ("Grok Reviewer") starts as that agent, not as the bare CLI.
- **Routine steps** understand "pause", "off", "turn on" and the like. A word Viby can't place is asked about on the card; it no longer runs the routine instead.
- **`vibeforge tell` and `vibeforge task` take `--wait`, `--title` and `--timeout` after the message again,** as in 2.16. In 2.17.0 they became part of the message, and the answer wasn't waited for.
- **The phone's mic keeps what you said when a press is interrupted,** and keeps listening when the phone first asks for the mic, as before 2.17.0, which threw the recording away.
- **On a task waiting its turn, In a copy** starts it once, at the terminal's size, without an "already running" error.
- **The plan card:** typing a new workspace's name or folder no longer drops a space or a key when you pause. Lookup, task and routine steps say what they will do (Look up, Run task, New task, Run routine, Turn on or off routine), on the computer and the phone, and a task or routine that isn't there is named as one.
- **Lookups** match a folder by its own name, so the folders inside one match no longer push the others out of its eight results, and read the disk without holding up the window.
- **Viby asks its planner again** only when the answer promised to do something without a step for it, not when it was waiting on you ("once you tell me which branch").
- A terminal whose recording started and stopped in quick succession could go on recording after its run had ended.

## [2.17.0] - 2026-11-14

VibeForge's orchestrator becomes **Viby** — an anthropomorphic, voice-aware companion with situational awareness across workspaces, agents, tasks and routines, plus fixes from a full codebase audit.

### Added

- **Viby: VibeForge's anthropomorphic orchestrator.** Maestro is now **Viby** (recognizing "Viby", "Vibey", "Vibe" and "Maestro" by voice). Switching between planning CLIs (Grok Build, Claude Code, Codex, Antigravity CLI) keeps the conversation going by carrying a recap of recent turns into the new planner.
- **Two-beat `lookup` step.** Ask Viby to find a past session, branch or project folder on disk and it emits a `lookup` step; VibeForge immediately searches run history, workspace git branches and project folders on disk (`~/Projects`, `~/Documents`, `~/Desktop` and the projects folder up to depth 3) and hands the findings back in the same turn so Viby can plan the real `workspace` and `start` steps right away.
- **Full situational awareness, Agents, Tasks and Routines in Viby.** Viby knows each workspace's recent runs, your saved **Agents**, **Tasks**, **Routines** and default CLI. A `start` step can launch a named Agent (with its brief, memory and skills) or use your default CLI when none is named; `task` steps run or create and execute board tasks; `routine` steps run a routine now or enable/disable it.

### Fixed

- **2026-11-14 full codebase audit:** fixed planner empty-promise stalls and Grok resumed-session stale workspace lists; atomic temp-file writes in `writeText`; symlink-cycle protection in skill copy; ReDoS and path traversal guards across `replies.ts`, `usage.ts` and `vcs.ts`; `execFile` buffer and timeout limits; PTY host write backpressure and terminal capture flush ordering; WebGL context leak on unmount; and Phone Companion SSE overlap, mic stream cleanup and focus restoration.

## [2.16.0] - 2026-11-12

**2.16.0: Maestro makes workspaces, starts each CLI on the model and effort you ask for, and tells you when one is done; Apply keeps every byte; and a long list of fixes from a full audit.**

### Added

- **Maestro makes workspaces.** Say "make a workspace called Star Ledger as a git repo and start Claude there" and the plan has a **New workspace** step: its name, its folder (in Settings → Maestro's new **New workspaces go in**, or the folder most of your workspaces sit in, else `~/Projects`) and whether to run `git init`. Go makes the folder and adds it to Code; a folder that's already there is only added, never written into or emptied. Later steps in the same plan can work in it.
- **Model and effort for each CLI Maestro starts.** "Start Claude on opus at high effort" starts it with `--model opus --effort high`. Each start step on the plan card has a model and an effort, with only the levels that CLI takes: Claude Code, Grok Build, Codex, Antigravity CLI, Copilot, Muse and Pi have efforts; Kimi and Cursor Agent take a model only.
- **Maestro opens a CLI where you are.** "Open Claude in VibeForge" starts it in the workspace itself, with no branch, copy or first instruction. A branch left empty on the card means the same.
- **Maestro hears back.** When a CLI it started finishes a stretch of work, its conversation says so, with what changed, **Open in Code** and **Review**; when one closes by itself it says that too. Asking "how's it going?" gets an answer that knows what each CLI was asked, which branch it's on and which copies wait for review.
- **Apply, Discard and Show in a plan.** "Apply the fix-tray copy", "throw away the parser copy" and "show me Grok" are steps now. Apply, Discard and Stop always wait for Go, even under **Just go**.
- **The plan card warns** when a workspace has edits you haven't committed, since a copy starts from the last commit and leaves them behind.
- **On the phone:** **Forget this phone** in its settings; the pairing code is hidden as you type it, with Show; Settings → Phone warns when the page was reached through a tailnet name without Tailscale's sign-in header (that's what `tailscale funnel` looks like); and the page reloads itself once this computer runs a new version.
- **Keyboard:** menus open on their first item and move with ↑/↓/Home/End; the Files tree moves with the arrow keys; Ctrl+N/Ctrl+P in Go to anything and F2 to rename a workspace are on the shortcuts sheet.

### Changed

- **Maestro answers sooner.** Claude Code and Grok Build plan at low effort, and Claude Code plans without loading your MCP servers.
- **Maestro matches names better.** "GitHub Copilot" and "Copilot CLI" find Copilot; a two-letter name such as Pi no longer matches inside longer words.
- **The in-app Update runs the installer of the release it found,** checked against the SHA-256 GitHub lists for it, instead of the website's `/install`. A git checkout updates with `npm ci`.
- **Releases are built and published in two steps:** the build runs with a read-only token, and the publish step, which runs none of the project's code, attaches a build provenance attestation.
- **The installer** downloads nothing when you already have the newest version (`VIBEFORGE_FORCE=1` reinstalls), runs one at a time, keeps your previous copy until the new one is unpacked, puts the old copy back if it's stopped midway, checks the ready-made terminal module loads on your system (and builds from source if not), and reads only a 404 as "this release has no ready-made build". Uninstalling names every folder VibeForge used.
- **Lighter on the phone's data:** the page asks again only for what changed, compressed, and plan limits no longer hold up the rest.
- **The website** shows everything without JavaScript, and serves HSTS.

### Fixed

- **Apply keeps every byte.** A text file in an older encoding (Latin-1, Windows-1252, Shift-JIS) came through Apply with its special characters replaced, and its copy was then removed. A repository a CLI cloned inside its copy was silently left out; now the copy stays and Apply says so, and a nested repository with no commits gets a plain message naming the folder.
- **The browser dock no longer stops working** once a page in it closes itself, and closing the window no longer throws.
- **Arrowing through a list no longer hands the keyboard to a live terminal,** where your next keys (Enter included) went to the CLI.
- **VibeForge no longer waits on a slow or prompting shell profile to open its window.**
- **No more spell-check download from Google** on first start; the update check and voice downloads carry no cookies from the browser dock; and the Plan limits hint names Google, which it asks for Antigravity.
- **After an update, before you restart,** every view still opens, and VibeForge offers Restart rather than Update now.
- **Agent talk:** `vibeforge task --wait` reports back as a message when the asking CLI's command gave up first; several hand-offs at once respect the working limit; Review with… and Send changes from a subfolder include files that were already edited.
- **Runs count only their own changes,** not edits that were already in the folder when they started.
- **Double starts:** pressing Continue twice, or two messages to a new chat at once, start one session.
- **Routines on an interval** no longer fire twice the night daylight saving ends.
- **Plan limits** no longer predict "full" after the window resets; token days stay right after a change of time zone.
- **Terminals:** opening a pane while its CLI prints no longer shows output twice; a pane closed while starting no longer leaves its CLI running; new panes no longer open hidden behind a maximized one; a finished run's screen copies with Ctrl+C and lets app shortcuts through; terminals that die with the terminal host show as ended; the terminal host ends its terminals properly when the terminal VibeForge was started from closes.
- **Smaller fixes:** "Put it back in Needs review" stays put; an agent's Good at with two spaces no longer saves in a loop; the New agent dialog keeps what you typed; removing a CLI in Settings has Undo and New code asks first; deleting the first agent or skill opens another; double-clicking a file opens it without pasting its path twice; Ctrl+Shift+Enter closes the Write box and Ctrl+Enter sends; the tour keeps the keyboard to itself; a dictation started by click survives the window losing focus; terminal links show where they really go; long lists say where they stop; the run Details tab speaks your language.
- **On the phone:** an error stays on screen until you close it; with VibeForge closed, a correct pairing code says the computer can't be reached instead of "didn't match"; nothing waits forever on a stalled link; Go no longer starts a plan whose last edit didn't reach the computer; text from the phone is cleaned of control characters before it reaches a terminal.
- **Under the hood:** saved review patches are capped and tidied after three days; a quit waits for a deleted task's or discarded copy's branch to go; a busy phone port is tried again; the terminal host's errors reach the log; the reply watcher no longer loses long turns.

## [2.15.0] - 2026-11-09

**2.15.0: installing and updating take seconds, with nothing to compile, and a one-screen guide to which part of VibeForge fits what you want to do.**

### Added

- **Which one do I use?** Ten lines from what you want to where to do it: a quick question goes to Chat, an agent's work in its own copy to Tasks, a job on a schedule to Routines, a CLI asking another to Settings → Agents together, and so on. It's a step in the welcome tour, an item in Help in the rail (where each place is a link), and a section of the README.

### Changed

- **Installing and updating take seconds, with nothing to compile.** Each release now carries a ready-made build for x86-64 Linux. The installer downloads it (about 100 MB), checks it against the release's SHA256SUMS and swaps it in, so `git`, `base-devel` and `python` are no longer needed and any Node from 20 on will do. It still builds from source for a release without one, on another CPU, with `VIBEFORGE_BRANCH`, or when you set `VIBEFORGE_FROM_SOURCE=1`, and says which way it went. A copy the installer made switches over at its next update, and the git checkout it replaces stays in `~/.local/share/vibeforge-app.previous`. A git checkout you build yourself keeps building.
- **The website's Maestro screenshot** shows Maestro as it is now: its name, and a plan whose steps wait for Review, Apply or Discard.
- **Under the hood:** the five largest files (the main process, the message desk, the store, the Code view and the phone page) are split into parts with one job each, every keyboard shortcut comes from one list that also feeds the terminal pass-through and the Help sheet (which now lists Ctrl+Z), and the terminal host, `vibeforge tell` and the phone page are type-checked like the rest of the code. Nothing changes in how they work.

### Fixed

- **Maestro's Running list** no longer shows a scrollbar when everything fits (seen at 1.25 scale).
- **A terminal no longer takes focus from a menu or dialog you just opened.** When a CLI appeared on screen while Ctrl+K or a dialog was open, the new terminal took the keyboard and Esc stopped closing what you had open.
- **A half-edited `engines.json` is left for you to finish,** as `settings.json` already was, instead of being set aside the moment VibeForge read it. Run search takes `%` and `_` as plain characters.
- **Agent talk:** Stop during `vibeforge task --wait` says a person stopped it, not that the task ended; a handed-out task whose Start fails stays in "N to start"; `vibeforge apply <title>` picks the asking CLI's own task when two share a title; a late answer is cleaned before it's sent and saved.
- **Terminals lost when the terminal host crashes** end like any other, so a spoken answer waiting on one stops waiting.
- **On the phone:** pairing with the computer out of reach says so in your language and lets you try again; Send clears only the box it sent from; a session that's gone no longer slows the desk's updates.

## [2.14.1] - 2026-11-08

**2.14.1: VibeForge runs on Electron 45.**

### Changed

- **Electron 45** (Chromium 156 and Node 24.22), the newest line, for its security fixes. VibeForge is now built with Vite 8 and checked with TypeScript 7. Nothing changes in how the app works.

## [2.14.0] - 2026-11-08

**2.14.0: Maestro's work comes back for review, Apply works over your own edits, and a long list of fixes from a full audit: safer updates, a phone that disconnects when you say so, and a faster desk with many CLIs open.**

### Added

- **Maestro's work comes back for review.** Each CLI a plan starts on a new branch now works in its own copy, as a task's does. When it's done, its step on the plan card and the **To review** list beside the conversation offer **Review** (the diff, file by file), **Apply** (its changes come into your workspace as uncommitted edits, and the copy, its branch and its workspace are tidied away) and **Discard** (with Undo). Before, those checkouts piled up beside your projects with no way back.
- **Undo when you delete an agent.** Its folder, memory and routines go to the trash together, and **Undo** brings them all back. You no longer type its name to delete it; VibeForge asks only when a CLI is running as that agent.
- **Shift+Esc closes a sheet from inside its terminal.** Esc typed into a terminal now reaches the CLI (Claude Code uses it to stop a turn) instead of closing the sheet around it.
- **Maestro in the first-run tour,** with Ctrl+Shift+O, and the tour's view keys now read Ctrl+1…9.
- **The principles, written down.** [docs/principles.md](docs/principles.md) says what VibeForge does and won't do, and names the update check as the one networked call that is on by default. [SECURITY.md](SECURITY.md) says how to report a vulnerability privately.

### Changed

- **One name: Maestro.** The page, Settings, shortcuts, messages and the README all call it Maestro now, in every language.
- **No more example prompts in Maestro.** The three sample sentences under "Tell VibeForge what to start" are gone from Maestro, its bar and the phone's Maestro page. The box and its hint are all you see now.
- **Maestro plans with a CLI you have.** Until you pick a planner in Settings → Maestro, it uses Grok Build when that's installed, else the first of Claude Code, Codex and Antigravity CLI that is. Before, a machine without Grok Build was told nothing could plan.
- **A message from Maestro to a running CLI waits for it to be free,** through the same queue as CLIs' messages to each other, and goes in as you wrote it. It no longer lands mid-turn, after Stop, or at a bare shell prompt once the CLI has quit.
- **Faster with many CLIs open.** Token counts read the CLIs' logs in slices, so a first scan of gigabytes no longer freezes the window. Settings, engines and agents are read from disk only when they change. The run page, lists and toasts re-render only when what they show changes. The fast terminal renderer goes to the terminals you can see. The glow costs less to draw and rests while VibeForge isn't the focused window. Reply watching reads only what's new in a log.
- **A pane that floods output keeps memory in check.** The terminal host holds back a program that prints faster than its screen can follow, instead of growing without limit.
- **Tasks and routines waiting for their folder survive a restart,** and take their turn again once the CLIs the window reopens have started.
- **Saved messages and patches are kept for three days,** not just the newest forty, and never while a message still points at one.
- **Whisper's server stops after two idle minutes,** not ten.
- **The website loads nothing from Google.** Its fonts are served by the site itself. It also gained a favicon, a sitemap, a 404 page, clearer faint text and a page screen readers can follow.
- **Updates can't leave VibeForge broken.** The installer builds an update beside the installed copy and swaps it in only once the build has worked; the copy it replaced stays in `~/.local/share/vibeforge-app.previous`. A download of the installer that is cut off runs nothing. `--uninstall` also removes Start at login, and the installer finds Muse, Pi and Hermes among your CLIs.
- **Releases come only from a tested commit on `main`,** and each one carries `install.sh` and its SHA-256.

### Fixed

- **`vibeforge apply` reaches the app.** A lead CLI's `vibeforge apply <task>` started a second VibeForge, which quietly closed, so the lead was told nothing and nothing was applied.
- **An update with no network says it failed.** It used to say "Updated" and offer a restart into the same version.
- **Apply works over your uncommitted edits.** Applying a task's copy failed with "The changes don't apply" whenever you had uncommitted edits in a file the copy also changed. Each file is now merged three ways against what's on disk: changes to different lines both go in, the same lines get conflict markers, and a binary or a file one side deleted keeps your version and says so. Git's own index is never touched.
- **Escape closes only the top layer.** Esc on a task's menu, or on a question over a sheet, used to close the sheet too.
- **Focus comes back** after closing Ctrl+K or the Ctrl+Shift+O bar, so you can type into the terminal again without clicking it.
- **Shortcuts wait under dialogs.** Ctrl+Shift+D, E, W and M no longer act behind a dialog, holding Ctrl+Shift+D opens one shell rather than one per key repeat, and a second question no longer leaves the first unanswered.
- **Pane sizes are kept** after a restart.
- **Two CLIs a plan starts in the same workspace each get a pane.** One of them could end up running with nowhere to see it.
- **Links in terminals open.** Clicking a link a CLI prints (Claude Code, gh and compilers do) showed a warning and then nothing. The exit line under an ended terminal is translated too.
- **Agent talk keeps to its limit.** Messages queued while a CLI was busy all slipped past the limit on how many CLIs may send without a person, and a terminal's automatic answers to a CLI counted as a person typing, which lifted Stop.
- **Undo after deleting a task brings back a working copy,** even if another task tidied the repository's copies in the meantime. A copy's branch that already has commits is kept under a new name rather than reset.
- **Runs show after you restore the data folder under another home folder,** and cleaning up never reaches outside the data folder.
- **Restart after an update opens the window,** not a hidden copy in the tray, when VibeForge was started at login.
- **A broken run index no longer stops VibeForge opening.** It's set aside and rebuilt; a start that still fails says why and where the log is, instead of leaving a copy with no window.
- **Closing with live terminals no longer stalls them** while VibeForge asks, and **Quit no longer hangs** on a connected phone or brings the terminal host back mid-quit.
- **A model download on a full disk fails and can be tried again,** instead of hanging until restart.
- **On the phone, a recording that reaches three minutes is kept,** not refused, and the page keeps updating on a slow link instead of stalling.

### Security

- **Electron 44.10.2,** which fixes two high-severity advisories in the version 2.13.0 ran on.
- **Only VibeForge's own page gets the app's bridge.** A link or script pointing the window at another page, a file on disk included, is refused, and calls from any other page are turned away.
- **Turning the phone page off, or making a new code, disconnects a phone at once.** A phone that kept polling used to keep control with the old code. The page also answers only to this computer's own names and its tailnet name, can't be shown in another site's frame, and says nothing about this computer before pairing.
- **settings.json, which holds the phone code, is readable by you only.**
- **Whisper models and Piper voices are pinned to a release and checked** against their size and SHA-256 before they're used.
- **The control socket's fallback lives in a private folder** when there's no runtime folder, and VibeForge's debugging switch is kept out of terminals and planners.

## [2.13.0] - 2026-11-07

**2.13.0: Maestro on your phone. Say what to start where, from the couch, and your computer plans it and sets it up.**

### Added

- **The Orchestrator on your phone.** **Maestro**, at the top of the phone page's desk, is the desktop's Orchestrator: the same conversation, planned by the same CLI on the computer. Plans come as the same cards, where you can change a step's CLI, workspace, branch or instruction, leave a step out, then **Go** or **Cancel**; **Show me first** / **Just go**, who plans, **New**, and the **Running** list (open a CLI, stop one, or **Stop all** the ones it started) are there too. Tap the mic and speak, or hold it and let go: the phone records, and the computer's own whisper turns it into words, told your workspace names as the desktop's box is. The audio goes over your tailnet to the computer and nowhere else, isn't kept, and the words wait in the box for **Send**. The mic shows when Settings → Voice on the computer has whisper.cpp and a model.

## [2.12.2] - 2026-11-07

**2.12.2: Open in Code from the Orchestrator bar takes you straight to the terminal.**

### Fixed

- **Open in Code from the Orchestrator bar puts the bar away.** Pressing Open in Code on a plan step in the Ctrl+Shift+O bar opened the CLI's terminal underneath the bar, which stayed on top until you closed it, and the first click anywhere else only closed it. The bar now closes as the terminal opens.

## [2.12.1] - 2026-11-07

**2.12.1: talking to the Orchestrator gets your project names right.**

### Fixed

- **Dictating to the Orchestrator hears your workspace names.** Whisper is now told the workspaces' names when you talk in the Orchestrator's box, as it already was for agents and CLIs, so "Star Ledger" or "frontier halls" no longer come out as other words.

## [2.12.0] - 2026-11-07

**2.12.0: talk to VibeForge itself. Say or type what to start where, and one of your own CLIs plans it while VibeForge sets it up.**

### Added

- **The Orchestrator: talk to VibeForge itself.** Say or type what to start, such as "start Claude Code in VibeForge on a new branch called fix-tray and do this, and Grok in Dune to do that", in **Maestro** in the rail or from any view with Ctrl+Shift+O. Hold Ctrl+Shift+Space in its box to dictate. Grok Build turns it into a plan (or Claude Code, Codex or Antigravity CLI, below), in one short turn, using that CLI's own plan: no API key, no local model. VibeForge carries it out: each CLI starts in its own copy of the workspace on the new branch, with its instruction, in a Code pane, and your folder stays where it is.
- **Four planners, and a model for each.** Grok Build, Claude Code, Codex or Antigravity CLI plans, each in a turn that can't change anything (tools off, Codex's read-only sandbox, Antigravity's plan mode). Settings → Orchestrator → **Model** picks what it plans with: its default, one it lists (Grok Build and Antigravity are asked when you open the list; Claude Code's are haiku, sonnet, opus and fable), or one you type. A planner that isn't signed in says so.
- **A plan card before anything starts.** Each step shows its CLI, workspace, branch and instruction; change any of them, drop a step, then press **Go**. **Just go** in Settings starts plans at once, except one with something missing. The Orchestrator can also message a running CLI, close one, or tell you what's running. It answers in text, and never picks a CLI you didn't name.
- **Running, with Stop all.** Beside the conversation, every coding CLI that's open, the Orchestrator's own marked, each with Open in Code and Stop, and Stop all for the ones it started.

## [2.11.0] - 2026-10-29

**2.11.0: a lead hands parts of the work to the agents best suited to them, and you decide whether those tasks wait for you or start on their own.**

### Added

- **A lead for your team.** Pick a **Lead in Code** in Settings → Agents together, such as Claude Code. When a Code pane starts it, it's told your team: the agents allowed in that workspace, what each is good at and what it costs. It hands them parts of the work with `vibeforge task` when another agent is better or cheaper for a part, or when parts can run at the same time, and does the rest itself. Its Claude Code runs `vibeforge` without asking each time.
- **Good at, and cost.** Each agent's Settings tab has a one-line **Good at** and a **Cost** (Cheap, Everyday or Strong) for the lead to choose by. `vibeforge who` lists them too, and only the agents allowed in the asking CLI's workspace.
- **Ask first, or Go ahead.** Under **Ask first**, the default, a task a CLI hands out waits for you: its title bar shows "N to start", to start them or discard them. Under **Go ahead** tasks start at once, up to how many work at the same time and how many a CLI hands out between two of your messages; past those limits they wait for you the same way.
- **The lead can apply its helpers' work** with `vibeforge apply <task>`, if you turn that on. It ends the helper's session and brings its changes into your folder as uncommitted edits. Otherwise you apply them from the task, as before.

### Changed

- **Handed-out tasks wait for you by default.** Since 2.7, `vibeforge task` started a task at once. It now waits for your Start unless Settings → Agents together says Go ahead.

### Fixed

- **A helper stuck on a question says so.** A handed-out task's CLI that stops at a question for a person (Grok Build 1.0.70 asks whether to trust a new folder) used to be reported as finished, with its screen as the answer. The report now says it may be waiting for you and shows the end of its screen, and its real answer follows as a second report once it carries on.
- **A CLI that never moves is still checked.** A task whose CLI showed one screen and never changed it was never looked at again, so its report never came.

## [2.10.0] - 2026-10-28

**2.10.0: CLIs in Code know about each other, and a task you hand out reports back when it's done.**

### Added

- **Handed-out tasks report back.** When an agent finishes its turn on a task another CLI handed it with `vibeforge task`, that CLI gets a report as a message: what the agent said, its changes as a patch with the files listed, and where its copy is. If the task ends before the agent answers, the report says so. The task's terminal shows "Reports to …" until then, and its stop button cancels the report. `--wait` still prints the first answer right away instead.
- **CLIs in Code know about each other.** Claude Code, Codex and Grok Build started in a Code pane are now told about `vibeforge who`, `tell` and `task`, added to their own instructions, so they use them without being shown how. Codex is left alone when its own config sets developer instructions. Turning off Settings → Agents together turns this off too.

### Fixed

- **`vibeforge task` takes the names `vibeforge who` prints.** `who` listed agents by a shortened name, which `task` didn't accept for agents with long names ("No agent called vibeforge-github-repo-ma"). `who` now prints each agent's id, and `task` still takes the shortened names too.
- **Task titles are cut at a word.** A long first line was cut at 80 characters mid-word, so "…containing the single word: hi" became a title without the "hi". It now ends at a whole word with "…".

## [2.9.0] - 2026-10-28

**2.9.0: pick any theme in Settings, and keep it when the desktop switches.**

### Added

- **Pick any theme in Settings.** Settings → Appearance → Colours still follows your Omarchy theme by default, and now lists every theme next to it: the ones installed on your machine, your own included, and Omarchy's 22 stock themes, which VibeForge now ships so they work without Omarchy too. Click one, or move with the arrow keys, and the whole window changes at once. A pinned theme stays when the desktop switches to another; if it is removed, VibeForge goes back to following Omarchy and says so. Ctrl+K finds them too: type "tokyo" and press Enter.

## [2.8.1] - 2026-10-27

**2.8.1: Start at login shows VibeForge in the tray again.**

### Fixed

- **Start at login shows the tray icon.** At login VibeForge could start before Omarchy's bar was ready to take tray icons. It started, hidden as it should be, but with no icon there was nothing to open it from, so it looked as if it hadn't started at all. It now watches for the bar's tray and adds its icon whenever one appears, including after the bar restarts.

## [2.8.0] - 2026-10-27

**2.8.0: the Tokens tab counts OpenCode and Copilot CLI, and Antigravity's tokens show while its session is still open.**

### Added

- **Tokens from OpenCode and Copilot CLI.** The Tokens tab now counts OpenCode, from its `opencode.db` (1.x and 2.x), and Copilot CLI from 1.0.95 on, from the usage record it writes for each model call. A forked session's copies of earlier calls are counted once. Cursor Agent keeps no token counts on disk, and Crush keeps only each session's latest context size, so neither appears.

### Fixed

- **Antigravity's tokens show while its session is still open.** Its conversation databases hold new writes in a side file (`-wal`) until the CLI closes, and the Tokens tab only noticed them after that. It now sees them on the next refresh.

## [2.7.2] - 2026-10-20

**2.7.2: Send to… and review stay in the workspace you meant, a review sees only the changes it was asked about, and answers between CLIs no longer get lost.**

### Fixed

- **Send to… and Review with… never pick a CLI in another workspace unseen.** With one other CLI open somewhere else, the menu went straight to what to send, so "Ask Claude Code to review" pasted the review into a Claude Code in a different workspace (and Send to… jumped there). The menu now lists that CLI with the workspace (or task, chat or routine) it is in, and only skips the choice when the one other CLI is in the same workspace.
- **Review with a new CLI here.** The send menu can start a CLI in a new pane beside this one to do the review, so reviewing doesn't need a second CLI open first.
- **"Its changes" are only its changes.** A review or Send to… → Its changes included every file that was already changed or untracked when the CLI started. Files that were already changed then, and that it hasn't touched since, are now left out; when nothing is left, the review says so and waits for a turn that changes something.
- **Messages to a CLI that has just started** wait until it has drawn its first screen and gone quiet, instead of landing while it is still starting.
- **Handles stay put.** `vibeforge who` names (`claude`, `claude-2`) no longer shift when a CLI closes, so an answer addressed to one can't reach another CLI that started later.
- **An answer isn't lost when the asking CLI stops waiting.** Claude Code's shell tool gives up on a command after two minutes, while `vibeforge tell --wait` waits up to nine. An answer that came after the tool hung up was dropped; it now arrives as a message.
- **The plan meter no longer freezes the window.** Looking for a Gemini (Antigravity) sign-in in the desktop keyring ran on the window's main thread, and a locked or slow keyring held everything up for as long as a second and a half on every plan refresh. It now runs in the background.
- **Writing from the phone or a chat counts as you stepping in**, as typing in the terminal already did: it starts the message count between two CLIs again and lifts a Stop.
- **Stop while a message is going in** no longer drops another message waiting in the queue, a delivery asked for at the end of a pass is no longer put off by a second, and a waited-for answer that never comes stops showing as waiting after half an hour.

## [2.7.1] - 2026-10-20

**2.7.1: clicking a terminal no longer interrupts two CLIs talking, and `vibeforge who` reads like your prompt.**

### Fixed

- **Clicking a terminal no longer counts as typing.** CLIs such as Claude Code ask the terminal to report focus, and those reports reset the message count between two CLIs and lifted a Stop. Focus and mouse reports are now ignored; keys still count.
- **`vibeforge who` shows folders under your home as `~/…`**, as a shell prompt does, instead of the full path.

## [2.7.0] - 2026-10-20

**2.7.0: your CLIs can talk to each other, review each other's changes and hand out tasks.**

### Added

- **Agents together.** A coding CLI in any VibeForge terminal can now talk to the others: `vibeforge who` lists them, `vibeforge tell <name> "…"` pastes a message into another CLI once it is free (labelled with who sent it and how to answer), and `vibeforge tell --wait` brings the answer back, from the session logs of Claude Code, Codex, Grok Build and Kimi Code, or from the screen for other CLIs. An answer that takes longer than the wait arrives later as a message.
- **Hand out tasks.** `vibeforge task <agent> "…"` gives a VibeForge agent a task that runs in its own git copy of the workspace, never in the asking CLI's folder. The task says who asked for it, a person still applies its changes, and a task handed out this way can't hand out more. Agents that VibeForge starts are told about these commands.
- **Send to… and review.** The send button on a Code terminal's title bar puts that CLI's last answer, the selected text or its changes into another CLI's prompt as a draft, and **Ask … to review its changes** has another CLI review the diff when this one's turn ends, then sends the review back.
- **Limits you can see.** Two CLIs can trade 8 messages before the next one waits in the prompt for you to press Enter, and typing in either terminal starts the count again. A chip on the title bar shows who a CLI is talking with, and its stop button ends it. **Settings → Agents together** turns it all off or changes the message limit and the review rounds.
- **Ctrl+K finds what things say.** Typing three letters or more also finds a task by its details, a routine by its prompt and a skill by its procedure, with the words around the match.

### Changed

- **New tasks work in their own copy.** A new task in a git workspace starts with **Work in a separate copy** on, so its agent never edits the folder you or another agent are in. Switch it off on the task to work in the workspace itself; existing tasks keep their setting.
- **Everything in your language.** The tray menu, the quit question, the "still running in the tray" notice, desktop notifications for tasks and routines, plan alerts, schedule descriptions (on your language's clock) and git's change summaries ("2 files +10 −1") now follow VibeForge's language.

### Fixed

- **A routine that can't start says so.** When a scheduled routine fails before its CLI runs (its folder or CLI is gone, or the CLI won't spawn), you now get the same desktop notification as a run that ended, with the reason, and the third failure in a row still says so once.
- **A routine waiting its turn says so.** A due routine that waits for another coding CLI in its folder sends one notification for that slot, naming who it is waiting for.
- **A task or routine on a trust or sign-in question keeps its folder.** Until it has started working, other waiting work doesn't start in the same folder, so nothing lands while the question is still up.
- **Applying a copy with no changes tidies it away.** The copy is removed and the task is marked done, instead of staying until you discard it.

## [2.6.2] - 2026-10-16

**2.6.2: Gemini and Gemini 4 Argon plan limits, and Antigravity CLI token counts.**

### Added

- **Gemini plan limits, including Gemini 4 Argon.** When you are signed in to Antigravity CLI (`agy`) and plan limits are on in Settings → Usage and activity, VibeForge now shows your Gemini 5-hour, 7-day and Gemini 4 Argon windows alongside Claude, Codex, Grok, Kimi and Muse, with the four-point Gemini spark on the desktop and the phone page. The sign-in is read from Antigravity's token file or the system keyring (`gemini` / `antigravity`).
- **Antigravity CLI token counts.** The Tokens tab now reads Antigravity's SQLite conversation databases (`~/.gemini/antigravity-cli/conversations/*.db` and `~/.gemini/antigravity/conversations/*.db`), counting fresh input, cache reads and writes, thinking and output per model (`gemini-4-argon-trial`, `gemini-3.8-flash-n`…) once per model call.

## [2.6.1] - 2026-10-14

**2.6.1: CLIs behind a mise wrapper start again, and the GitHub graph loads.**

### Fixed

- **CLIs installed through mise wrappers run again, and the GitHub graph loads.** Some setups put small scripts in `~/.local/bin` (`gh`, `codex`, `crush`…) that install a CLI through mise on first use and then run `mise x <tool> -- <tool>`. When mise's own folder for that tool is also on PATH, behind `~/.local/bin`, the script finds itself again and loops until something kills it. That is how the login shell's PATH looks, so the GitHub contribution graph timed out with "Command failed: gh api graphql…". VibeForge now runs the program behind such a script when it is on PATH, and uses the script only when nothing else is there. When `gh` does time out, the message says so.

## [2.6.0] - 2026-10-14

**2.6: Antigravity CLI, in place of Gemini CLI.**

### Changed

- **Antigravity CLI replaces Gemini CLI.** On 18 June 2026 Google stopped serving Gemini CLI to free, Google AI Pro and Google AI Ultra accounts. The terminal replacement is Antigravity CLI (`agy`). VibeForge hands it the first prompt with `-i` and reopens the latest session with `--continue`. When the CLI prints `agy --conversation <id>` on the way out, Continue uses that session. An `engines.json` that still has the original Gemini CLI row swaps it for Antigravity in the same place. A Gemini CLI row you edited yourself stays, which covers an API key or a Code Assist Standard or Enterprise license. Pick the model inside Antigravity with `/model` (it remembers). Gemini 4 Argon is offered there on Google AI Ultra and eligible Gemini Enterprise plans, under slugs such as `gemini-4-argon-high`. Token counts still read leftover Gemini CLI chat files. Antigravity does not write a plain token log, so its own usage stays in the CLI's `/usage` panel.

## [2.5.0] - 2026-10-12

**2.5: a desk that fits half a screen, a review you can do with J and K, and editors that save themselves.**

### Added

- **Review a morning's work with J and K.** Runs opens on the first run waiting for review. `J` and `K` step through the list from anywhere in the view, and **Next to review** in the run's header jumps to the next one waiting. Runs you reviewed during the visit stay in the list, so you can go back to them.
- **The diff, right away.** A finished run's Changes tab opens with its saved diff, under a list of the files it touched with the lines added and removed. Click a file to land on it.
- **Settings has a list of its sections.** A list beside the page follows the scroll and jumps to a section, and every section can be found by name in `Ctrl`+`K` ("engines", "sounds", "storage"…).
- **Start a CLI from an empty workspace in one click.** Next to New terminal there is a button for each CLI found on this machine.
- **Ctrl+K opens on what you were just in.** With nothing typed, it lists recent chats, workspaces, agents and open tasks before the views, and offers New chat, New task and New skill.
- **Agents have pixel faces.** Each agent gets a small mirrored pixel face drawn from its name, shaded like the logo, in place of grey initials.
- **What the lights mean.** The shortcuts sheet (`Ctrl`+`Shift`+`/`) now explains the waiting, working and finished marks and the review badges. The rail's tooltips say what each badge counts.

### Changed

- **A half-screen window fits.** On a narrow tile (half a laptop screen on Hyprland), list panels fold to their strip and open over the work area when you need them; picking a row puts them away again. Code's side panel steps aside, and the task board turns into two columns over two rows, instead of the whole view sliding sideways.
- **Editors save themselves.** An agent's Brief, Memory and Settings, and an existing skill, save a moment after you stop typing, and when you leave. `Ctrl`+`S` still saves at once. A quiet line says Saving, Unsaved or Saved.
- **Task and routine sheets lead with the next step.** A task's ember button is what usually comes next: Execute for a task to do, Mark done once it's been reviewed. Run again, Back to To do and Delete moved to the `⋯` menu, and the header shows one status chip. Save and Create sit in a footer that stays in reach.
- **New tasks start ready to run.** A new task picks an agent and a workspace that agent may work in, and choosing another agent moves the workspace to one of its folders.
- **Easier to read.** Faint text is lighter, so small grey text reads on cards and selected rows, and the smallest text size is now 11px.
- **Forms say less.** A long hint keeps its first sentence, with the rest behind a small ⓘ. The "don't put keys here" warning is one quiet line, the chat box shows two key hints, and Claude Code's folder-trust note shows only when Claude Code is picked.
- **Quieter lists.** A run that simply finished no longer carries a green Finished chip; the dot already says so. Chips show for runs that failed, stopped or exited with an error.
- **Shells are numbered.** Two plain shells in one workspace read "Shell 1" and "Shell 2" in their panes and on Home.
- **Home while setting up.** The numbered setup steps no longer repeat as buttons above them, and the 14-day strip waits for the first run.
- **Smaller pieces.** Voice models and voices are picked from a list with one Download button, an engine's command line shows once, and Runs' header gives its Review/Live/All switch the room.

### Fixed

- **Routine times in your language.** "Tomorrow" was always in English, and times used a 24-hour clock in Routines but the language's own clock on Home. Both now use the language's words and clock, and Home's Up next says the day when it isn't today.
- **Reduced motion is honoured everywhere.** With the system's reduced-motion setting on, views, sheets and glides now appear at once, not only the glowing marks.
- **Keycaps on ember buttons** were nearly invisible; they now take the button's text colour.
- **Start at login** said "in the tray" even with the tray off; its hint now says the window opens instead.
- **Task cards** said "running" in English in every language.

## [2.4.0] - 2026-10-10

**2.4: one place to type in a chat.**

### Changed

- **One place to type in a chat.** A running chat used to show the CLI's own prompt and a VibeForge message box under it, with two rows of key hints and a sentence explaining both. Now, while a session runs, its terminal is where you type: dictation and dropped files go straight into it, as in Code. For a longer message, press **Write** in the header (or `Ctrl`+`Shift`+`Enter` in the terminal): a box opens under the terminal, `Enter` sends and closes it, and `Esc` closes it and keeps what you wrote. Agents' chats work the same way.
- **Everything at the top.** The chat's name (click it to rename), its engine, its folder, Write, the mic and Stop now share one header, with a live dot beside the name.
- **Starting and picking up.** A new chat opens on one box in the middle of the pane, with the engine picker inside it. An ended chat dims its last screen behind a box that picks the conversation back up when you send. That replaces the separate Continue session button.
- **Scratch folders named after the chat.** A new chat's folder is named after its first message's first few words (`scratch/airbus-x-ray-a-blueprint`) instead of `scratch/chat-2`. Chats you already have keep their folders.
- **A tidier chat list.** Live chats come first, then Today, Yesterday and earlier days, with short times ("16m") so nothing gets cut off.

## [2.3.1] - 2026-10-09

**2.3.1: Kimi joins the token meter.**

### Fixed

- **Kimi's tokens are counted.** Kimi Code showed in plan limits but never in the Tokens tab. Its session logs (`~/.kimi-code/sessions`, or `$KIMI_CODE_HOME`) are now read like the other CLIs', and its whole history still on this machine is counted the first time, so All time includes it from the start.
- **The usage popover stays whole.** It placed itself once, from its height when it opened, so numbers that arrived a moment later could push it past the bottom of the window, and it scrolled past 60% of the window's height. It now moves as it grows, and may use the window's height.

## [2.3.0] - 2026-10-09

**2.3: tokens by the week, the month and all time.**

### Added

- **Tokens by week, month and all time.** The Tokens tab in the rail's usage popover now switches between today, the last 7 days, the last 30 days and all time, with a total for all your CLIs together. Coding CLIs clear their old logs (Claude Code after 30 days), so VibeForge keeps each day's count in `usage-days.json` in its data folder, and a day stays counted after its logs are gone. All time starts from the oldest log still on this machine the first time it runs. Nothing is sent anywhere.

## [2.2.0] - 2026-10-07

**2.2: copy a run into an issue, see the routine that keeps failing, and a round of fixes from an outside audit.**

### Added

- **Copy as Markdown.** A finished run's ⋯ menu copies it ready for an issue or a pull request: the CLI and agent, the folder, when it ran and how it ended, the prompt, the end of its transcript and its patch (a long patch is cut after a whole file, and says how many more changed).
- **A routine that keeps failing glows.** When a routine's last three runs failed, its card on Routines and its row on Home glow, with a line saying so, until a run succeeds. The notification for the third failure says "failed 3 times in a row", once.

### Fixed

- **A routine that waited its turn runs once.** A routine on a short schedule that waited for another coding CLI past its next slot used to run again as soon as the first run ended. It now counts as the newest slot due when it starts, so one run covers the whole wait.
- **A task's copy only touches its own repository.** Apply, Discard, Execute and Delete check that the repository named in the task file is the workspace's own. If it names another one, Apply refuses, and Discard and Delete remove only VibeForge's own worktree folder, without running git in that other repository.
- **A settings file you were editing is kept.** A JSON file in the config folder that doesn't parse, such as `settings.json` with a hand edit half done, is moved to `settings.json.broken` before VibeForge saves over it. Before, the next change in Settings replaced it.
- **The installer checks for the Node the build needs.** Node 20.19+ or 22.12+, which Vite asks for, instead of any Node 20. An older one used to pass the check and then fail the build.
- **Terminal host problems in your language.** When the terminal host can't start, stops, or keeps stopping, the message is now translated like the rest of the window. It was English in every language.

## [2.1.1] - 2026-10-05

**2.1.1: the words catch up with the app.**

### Fixed

- **Settings → Phone reads like a released feature.** The "not part of this prototype" line is gone, and the buzz is in the opening line. The Tailscale command has its own line with a Copy button, and the card says to use serve rather than funnel. The pairing code stays hidden until you show it, so a screenshot of Settings doesn't give it away, and its hint says that New code signs every phone out. **Open** tries the page on this computer.
- **Text that had fallen behind the app.** Routines say they fire while VibeForge is running, in the tray too, not only while its window is open. Runs' empty page says typed CLIs are recorded too. Muse is named where its token logs and plan limits are read, and in the CLIs the README and website list. Settings → Language says what is still English (the tray menu, some notifications, schedule descriptions) instead of "some other text", the Settings tooltip lists voice and phone, the data folder's description includes task copies, voice models and the log, and the plan panel says how to turn the rest of the plans on.
- **The phone page's first page** says VibeForge has to be running, not open, and that Start sets a new agent or CLI going. Its leftover English copy of its own sentences is gone; the app has served them all since 2.1.0.

## [2.1.0] - 2026-10-05

**2.1: your desk on your phone, plan limits for whoever is signed in, and another branch beside the folder you have.**

**A phone page: check your workspaces and tell a CLI what to do next, from your phone.**

- **Settings → Phone** serves a small page, off until you turn it on and listening on this computer only (`127.0.0.1:4737`). Pair it once with the code in Settings; reach it from your phone through Tailscale Serve (the README has the one command).
- **See what's happening.** Each workspace with the coding CLIs working, waiting or recently finished in it, the plan limits the desktop shows, and a CLI's screen, which opens at its end and follows new output.
- **Start and steer.** Start an agent allowed in a workspace, or any installed CLI on its own, with an optional first prompt. Send the next prompt, pick a finished run back up with your next instruction (a task resumes in its own copy, as its agent), and stop it. A CLI typed into a terminal is interrupted instead, so the terminal stays, and a message never lands in a terminal whose CLI has quit.
- **Buzzes** while the page is open, when a CLI starts waiting or finishes. A buzz on a locked phone is still to come.
- **In your language.** The page speaks the language VibeForge does, errors included.
- **The same look as the desk.** Square corners, JetBrains Mono with Geist headings, flat panels, the pixel plan marks, a slow ember while a CLI is working, and an amber glow when one is waiting. Plan limits start closed; Show in that panel opens them. The same pixel VibeForge as the website sits in the top bar, beside the V mark.
- **A first page.** A paired phone opens on the name, one line, and three buttons: How it works, Settings, and Enter. How it works and Settings each open a panel. Settings holds the switches for buzzes, plan limits, finished work, and larger text. Enter opens the workspaces. Tap VibeForge there to come back. A phone that is not paired still starts on the code.
- **A shorter list.** Each workspace has Show and Hide for its runs. One that is only finished starts hidden, so more workspaces fit on the screen. One that is working or waiting stays open until you hide it.
- **Created by ApexForge**, along the bottom, the same line as the desk and the website.
- **Installs onto the phone.** The first visit on a phone offers to install the page, on the code and the first page only, so the offer never covers a text box. Installed from that offer, it fills the screen.
- **The keyboard.** Tapping a text box shrinks the page to the space above the phone's keyboard. The box and its button stay on screen, and the terminal gives up the room.
- **A follow-up as a CLI leaves a shell.** Send looks at the terminal at that moment, so the second after a CLI quits is not typed into the shell. If the run is still closing, the follow-up waits and then resumes the session. A wrong pairing code during Send, Stop or Start brings the code form back.

**The usage meter follows the plans this computer is signed in to.**

- **Whoever is signed in.** Claude, Codex, Grok, Kimi and Muse each appear when that CLI's own sign-in is on this machine, and stay off the list when it isn't. Signing in to another one shows it on the next refresh, in the desktop usage tab and on the phone page.
- **Muse.** Its 5-hour and weekly windows come from the sign-in check Meta already uses. The extra key in that answer is thrown away and never saved. A plan with nothing used yet in its window shows 0%: Meta leaves the usage out of its answer until there is some, and VibeForge used to call that unreadable and keep showing the last window's numbers. Token totals come from Muse's own session logs, on this machine.
- **Codex from the sign-in too.** Its bar still comes from its logs, and also from the usage Codex itself asks for when `~/.codex/auth.json` holds a ChatGPT login. An API-key login adds no plan.
- **The newer reading wins.** Between refreshes, Codex and Muse keep whichever is newer: the last answer from the provider, or the line in that CLI's own log. The time on the bar is when that reading was taken.
- **Muse in Settings → Engines.** An engines list saved before Muse existed gains a Muse row, once. Removing that row keeps it removed.
- **Muse in Runs.** Typing `muse` in a workspace is recorded and labeled Muse, on the desk and on the phone, including when its launcher has swapped in `muse-bin-<version>`. The Prompts tab reads what you typed from Muse's own session log.

**Open another branch without moving the folder you already have.**

- **Its own workspace.** In Code, a workspace's menu has **Open another branch**. This folder stays on its branch. The branch you pick is checked out beside the project and added as its own workspace, named with the repository and the branch. A branch that is already checked out opens that folder instead of making a second copy. Removing the workspace later leaves the folder on disk.

**A git checkout opens the code on this computer.**

- **`vibeforge` builds when the checkout is newer.** Opening the app from a clone builds first when that code is newer than the last build, then opens the window. Quit and open it again to load code that changed while the window was open. The installed copy still updates through the installer.

**A tiled window can pan.**

- When other windows share the workspace, VibeForge shrinks to the tile instead of leaving the right side off the screen. Code, Chat, Agents, Runs and Skills stay wide enough to read, and a bar along the bottom of the window slides across whatever the tile cuts off. The list column gives a little of its width back while the tile is narrow. The side browser is cut to the part of the page still on screen, so panning it does not draw over the bar on the left.

## [2.0.0] - 2026-10-01

**2.0: agents take turns in a folder, and everyone waiting for you has a name.**

- **Agents take turns.** A task you Execute in its workspace, a routine you Run now, and a routine that comes due now wait while another coding CLI is busy in the same folder (or a folder inside it, in the same repository), and start on their own once it has been quiet for half a minute. An agent that's just sitting idle doesn't hold anything up, and your own Code terminals and chats never wait. The task sheet says who it's waiting for, with **Start now in a copy**, **Start now anyway** and **Stop waiting**. Home has a **Waiting their turn** list.
- **Every waiter has a name.** Home's new **Waiting for you** list shows each CLI that went quiet out of sight, by agent or CLI and where it is, and opens right there: the pane in Code, the chat, the task or the run. The tray menu lists them too, and one notification covers everyone who started waiting at once.
- **Each terminal glows on its own.** Looking at one pane no longer clears the others in the same workspace; the workspace keeps its glow until every terminal in it has been seen.
- **A CLI asking something when it starts counts as waiting.** Claude Code asking to trust a folder, or a CLI asking you to sign in, sat there unnoticed before. After 12 seconds on that first screen it glows like any other waiter.
- **Who else is in this folder.** Code panes, chats, Home's live list, the task sheet and the routine list name the other coding CLIs working in the same folder.
- **Hand off.** On a finished run, **Hand off** makes a To do task for another agent, with the run's notes: what changed, how it ended, and where the full transcript and diff are. Nothing starts until you Execute it.
- **Separate copies, said plainly.** The hint now says a copy has your committed files only (no `node_modules`), isn't a sandbox, and shares the workspace's ports. Copies of one repository are made, applied and removed one at a time.

**Why 2.0.** Execute and routines used to start whenever the agent, folder and engine were fine. Now they can wait. Existing tasks and routines are unchanged and still start at once when nobody else is busy in their folder. To keep the old always-start behaviour for one of them, turn off **Take turns with other agents in this folder** in its form, or set `shareCheckout: true` in its file. Waiting happens while VibeForge is running, including in the tray. If you quit, a routine slot that was waiting counts as missed, as before, and a waiting task stays in To do. Nothing in your config is rewritten, and 1.3 still reads it (it ignores the new field).

## [1.3.1] - 2026-10-01

**1.3.1: a task's copy can't take your real folder with it.**

- **Discard, Apply and delete only touch a task's own copy.** A task file points at its copy by path, and that file is plain YAML you, or an agent, can edit. If that path named some other folder, such as the project itself, Discard or deleting the task could remove it. Now VibeForge only stages or removes a copy that sits in its own `worktrees/<task>` folder. Anything else is left exactly as it is, and the task sheet says so, with a button to forget the record.
- **The conflict message says what Discard won't do.** When Apply leaves conflict markers, discarding the copy afterwards doesn't take them out of the workspace, and the message now says so.

## [1.3.0] - 2026-09-30

**1.3: talk from your chair, let agents work in their own copy, and find any run by what it said.**

- **Dictate without holding anything.** The mic now works as a click: click it, talk for as long as you like, click it again. Holding it and letting go still works, and so does holding Ctrl+Shift+Space. Code has a mic of its own in its toolbar, which types into the terminal that has focus and hands the keyboard back to it, so Enter sends.
- **A task can work in its own copy.** Turn on **Work in a separate copy** and Execute makes a git worktree of the workspace on a `vibeforge/<task>` branch. The agent works there, so it never edits the folder you, or another agent, are in. **Apply** brings the changes into the workspace as uncommitted edits (with conflict markers if the workspace changed the same lines meanwhile) and removes the copy; **Discard copy** throws it away.
- **Find a run by what it said.** Search in Runs, and Ctrl+K, look through every run's transcript as well as its title, prompt and folder, and show the words around the match.
- **Runs take a tenth of the room.** A finished run's terminal capture and saved diff are kept gzipped, which makes them about ten times smaller; they open as before. **Settings → Storage** shows where the space goes, and can remove runs older than 30 days, 90 days or a year, or the oldest beyond a size you pick. It keeps everything by default, and never removes a run waiting for review or the latest run of a chat or task.
- **Plan alerts.** Settings can notify you when a plan window passes 80%, 95% and 100%, once per step until it resets. Off by default.
- **Everything in your language.** Agents, Tasks, Routines, Skills, run details, Settings, toasts and the errors VibeForge reports are now translated, and times like "5 min ago" follow your language. Only the language you use is loaded, so the app starts with a smaller bundle than 1.2 despite the extra text.
- **Better with the keyboard.** Everything reached with Tab shows an ember focus ring, dialogs keep Tab inside them and give focus back when they close, and they have names for screen readers.
- **A quieter log.** A harmless browser notice that filled a third of `vibeforge.log` is no longer written, and bursts of the same error are folded into one line with a count.
- **A run that just ended says "just now"**, not "in a moment".
- **Installing with Node 22 works.** The build used to fail there (Node 22 doesn't list `node:sqlite` as a built-in, so the build tried to bundle it); it only worked on newer Node.

## [1.2.0] - 2026-09-30

**1.2: it glows when it needs you, and stays out of the way when it doesn't.**

- **What needs you glows like an ember.** A workspace or chat waiting for you is lit, not ringed: a bright core with a soft bloom around it, which flares once when it starts waiting and then breathes. Its row warms from a glowing left edge, and the view's own icon in the rail lights up too. A CLI at work is a slower ember, and a finished one glows green for a moment before it settles. With reduced motion on, the glow stays and the movement goes.
- **Runs read by project, a day at a time.** The Runs list has a heading for each day (Today, Yesterday, then the weekday and the date), and a Code run leads with its project, with the CLI on the line under it.
- **A quieter run header.** Continue or Stop, and Open in workspace, stay in view. Opening the folder and marking a run reviewed moved into the … menu.
- **Things move instead of jumping.** The rail's marker slides to the view you open, a list's highlight slides to the row you pick, and views fade in. ↑/↓ now also move through the Runs list.
- **The terminals you're not typing in step back.** In a split, the other panes dim a little; hovering one brings it forward.
- **Loading looks like what's coming.** Lists and a run's page show placeholder rows while they load, instead of a spinner or an early "No runs yet". A quick load shows nothing at all.
- **Undo instead of "are you sure?".** Deleting a chat, task, skill or routine happens at once, with Undo on the toast (or Ctrl+Z) for a few seconds. Only a chat or task that is still running asks first, since stopping it can't be undone.

## [1.1.0] - 2026-09-29

**What a run changed stays with it, and a link in Code opens beside the terminal.**

- **A run keeps the diff from the moment it ended.** When a CLI exits, a pane is closed, or the process is killed mid-task, the run saves the full patch: tracked changes since it began, and the text of new files. Changes shows that saved patch, so later edits in the folder stay separate. A new file over 256 KB, or a binary one, is named and left in the working tree. If VibeForge itself is killed before it can save, it writes the patch the next time it opens.
- **A link in a Code terminal opens the side browser.** Click an http or https address, including a local dev server, and that workspace's browser opens on it. Each workspace keeps its own page: switch projects and you get that project's page (or the empty card), and switching back leaves you where you were. The arrow on the address bar opens the page in your own browser, and so do links in Help, Settings, Home and the update dialog.
- **Open in workspace takes a run to its own workspace.** After Continue on a Code run from Runs, Open in workspace put the CLI in whichever workspace Code last showed, and stayed there. It now switches to the run's workspace first.
- **A CLI started with a prompt glows when its first turn is done.** `claude "fix the tests"` typed in a Code terminal starts working at once, and its workspace never glowed, knocked or notified for that first turn. Later turns did.

## [1.0.0] - 2026-09-28

**1.0: checked end to end, on a supported Electron.**

Nothing to relearn. Every line was read and every view gone through before this release, and what turned up is fixed below. From 1.0 on, versions follow semantic versioning: a change that breaks how you use VibeForge gets a new major version.

- **Electron 44, with Chromium 152.** VibeForge ran on Electron 37, which stopped getting security fixes in November 2025, so the browser dock showed web pages in a year-old Chromium. Updating downloads the new Electron once (about 120 MB).
- **Folder pickers open beside your projects**: next to the folder you picked last, or your newest workspace, instead of Downloads.
- **Closing the window quits when your bar has no tray.** Closing to the tray on a bar without one hid VibeForge with no icon to bring it back. It now checks that something shows tray icons (Omarchy's bar does), and a start at login waits a few seconds for the bar before showing the window instead.
- **Web pages in the browser dock can't use your microphone.** Electron gives a page every permission it asks for unless the app says otherwise, so a page open in the dock could turn on the microphone, send notifications or read the clipboard without asking. Pages now get only what a browser allows without asking: copying to the clipboard.
- **Quitting works when the terminal host is down.** If the terminal host had failed to start, or had stopped for good, quitting closed the window but left VibeForge running without one, and opening it again did nothing until that process was killed.
- **A terminal host that won't start says so once.** It was restarted every second, forever, with two error messages each time. Now a failed start shows one message, even when it happens as VibeForge opens, and a host that keeps crashing is brought back three times in five minutes, then left off with a note to restart VibeForge.
- **A settings.json you're editing by hand is left alone.** One that didn't parse, say mid-edit, was replaced with the defaults the next time VibeForge read it.
- **Release notes in the update dialog are formatted**, with lists and bold, instead of showing raw Markdown.
- **The tour shows every step.** "Every session is kept" was skipped when no terminal was open, which is every first run, so the count jumped from 4 to 6; its bold word also showed as `**run**`.
- **The Sounds toggles no longer black out the window.** Clicking one scrolled the whole app off screen, because each toggle's hidden checkbox sat outside the Settings scroll area. Every toggle now keeps its checkbox with it.

## [0.8.0] - 2026-09-28

**A desk that keeps your place.**

- **Views remember where you were**, even after a restart. Switch from Agents to Code and back (the rail or Ctrl+1…9) and you land on the same agent, tab and chat, with the lists scrolled where you left them. The same goes for Chat, Tasks, Routines, Skills and Runs.
- **Go to anything with Ctrl+K.** Type part of a name to jump to an agent, chat, workspace, task, routine, skill, view or a Settings section. From inside a terminal it's Ctrl+Shift+K, since Ctrl+K belongs to the program there. The logo at the top of the rail opens it too.
- **Sounds.** Short tones made on your machine: two soft knocks when a CLI or agent is waiting for you, a chime when a task, routine or typed CLI finishes, a lower tone when one fails, and a chirp when dictation starts, stops or is dropped. By default only while VibeForge is in the background, and never during Omarchy's Do Not Disturb (voice aside). Settings → Sounds turns each one off, sets the volume and plays them.
- **Agents tell you when they answer.** An agent chat that goes quiet while you're elsewhere now glows in Agents (the agent and the chat), puts a dot on the rail, and sends a notification that opens that chat. Before, only Code's workspaces did this.
- **Nothing you typed gets lost.** A half-written chat message, and unsaved edits to a brief, memory, agent settings, task, skill or routine, are kept when you switch views, close the sheet or quit, until you send, save or press Discard. Cancel in the routine editor still throws the edit away.
- **VibeForge in the tray.** An icon in Omarchy's bar with the other tray apps (pin it to the bar from the tray's arrow). Click to open the window; right-click for sounds, notifications, start at login, Settings and Quit. The icon gets an amber corner while something is waiting for you. Closing the window keeps VibeForge running there, so terminals and routines carry on. **Start at login, in the tray** (off by default) adds an autostart entry that opens VibeForge with its window tucked away. All three are in Settings → Tray and startup.
- **Back and forward.** Alt+→ goes forward again after Alt+←, and the mouse's side buttons do both, even over a terminal.
- **Arrow keys in lists.** With an agent, chat, skill, run or workspace focused, ↑/↓ open the one above or below; Home and End jump to the ends.
- **Voice is one gesture: hold to talk.** Hold Ctrl+Shift+Space, or the mic, and let go. The words go into the box or terminal that has focus and wait for Enter. Super+Alt+V talks to one agent, the one picked in Settings → Voice or the last you dictated to. After you send a dictated message, the first paragraph of the answer is read aloud. Tap-to-toggle, conversation mode (Ctrl+Alt+Space), the "Forge," commands, routing by an agent's name and auto-send are gone.
- **Finished runs keep their last screen.** A full-screen CLI that cleared the terminal on exit used to leave a blank run; the last frame with text is kept now, and older blank runs are rebuilt from their scrollback when opened.
- **Grok runs show what you typed.** A `grok` started in a terminal lists the prompts you gave it in the run's Prompt tab, read from Grok's own session log.

## [0.7.0] - 2026-09-26

**Plan limits.**

- **See how much of each plan you've used.** Click the pulse at the bottom of the rail: the new **Limits** tab shows Claude's 5-hour and 7-day windows, Grok's credits by product, Kimi's weekly and 5-hour windows, and Codex's limits. Each plan shows when it resets, the last day as a line, and when you'll run out at your current pace. The plan closest to its limit is marked **Hot**.
- **The rail follows your hottest plan.** The six squares under the pulse fill with it, turn amber past 80% and red when a plan is full, and the tooltip names it.
- **Off until you turn it on.** Settings → Usage and activity → **Show plan limits**. VibeForge then asks Anthropic, xAI and Moonshot at most every 3 minutes, with the sign-in each CLI already saved on your machine. It only reads those sign-ins: it never renews, rewrites or keeps them. When one has expired, the last numbers stay up until you next open that CLI. Only percentages are saved.
- Codex's limits come from its own logs, so they show without the switch. Token counts per CLI moved to the **Tokens** tab.

## [0.6.0] - 2026-09-26

**One way in, and a desk that notices.**

- **Type a CLI, get a run.** Type `claude`, `codex`, `grok` or any coding CLI in a Code terminal and VibeForge records the session as a run, from the moment it starts until you're back at the prompt: transcript, final screen and the git diff. The **run** link on the pane opens it, and sessions that changed files wait in **Needs review**. The rocket button, the launch bar (`Ctrl+Shift+L`) and the pane's "Run … here" menu are gone.
- **See who needs you.** When a CLI goes quiet or finishes in a workspace you aren't looking at, that workspace glows amber and the Code button in the rail gets a dot. With VibeForge in the background, a notification takes you there.
- **Workspace status at a glance.** One pixel per workspace: open, working, waiting for you, or finished.
- **Token usage.** Under the live pulse in the rail, today's tokens; click it for each CLI's usage today and this week, read from the logs Claude Code, Codex, Grok Build and Gemini CLI keep on your machine. Nothing is sent anywhere.
- **A year of commits on Home**, from git in your workspaces, drawn in your theme's colours. Pick **GitHub** in Settings → Usage and activity to show your GitHub contribution graph through the `gh` CLI you're signed in to (off by default; VibeForge keeps no token).
- **Copy and paste in terminals.** Ctrl+C copies the selection (and interrupts when nothing is selected), Ctrl+V pastes, and Omarchy's Super+C / Super+V work too. An image on its own still pastes into Claude Code.
- A quieter Home: empty sections hide, and your CLIs are a row of chips.

## [0.5.1] - 2026-09-26

A polish pass for daily use: a quieter Code view, terminals that say what they're running, and a rail you can shape.

### Code

- The engine buttons are gone from the top bar and empty panes. Type `claude`, `codex` or any CLI in a terminal, as you would anyway.
- The launch bar is hidden until you want it: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> or the rocket button opens it, <kbd>Esc</kbd> closes it. Dictated words with no terminal to land in open it too.
- Each pane shows just two buttons, ⋯ and ✕. The menu holds split, maximize and "Run … here".
- New shortcuts: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> / <kbd>E</kbd> for a new terminal right or below, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>W</kbd> to close one.
- Terminals are named for what runs in them: `claude` typed at a prompt reads "Claude Code" in its title bar, on Home and in the live list. Shells are named after their workspace.
- Workspaces drag to reorder, rename with a double-click, have a right-click menu, and <kbd>Alt</kbd>+<kbd>1</kbd>…<kbd>9</kbd> jumps to one from anywhere.

### Voice

- A CLI typed into a shell now answers out loud like one VibeForge launched, and "stop" interrupts it with Esc instead of Ctrl+C.

### Everywhere

- Right-click a view in the rail to hide it. **Settings → Rail** brings it back and sets the order; <kbd>Ctrl</kbd>+number follows it.
- Home is simpler: the stat tiles that repeated the headline are gone.
- Smaller fixes to headers, duplicate buttons and untranslated text.

### Fixes

- A routine that can't start (its folder or CLI is gone) now leaves a failed run saying why, instead of skipping silently.
- After a crash, a task you run again straight away is no longer knocked back to Review.
- Continue now reopens the last session for Copilot, Crush, Pi and Hermes. Existing `engines.json` files are left alone; delete yours to pick up the new defaults.

**Update:** use Help → Update to 0.5.1, or rerun `curl -fsSL https://vibe-forge.net/install | bash`.

## [0.5.0] - 2026-09-26

Talk to your agents, and hear them answer. Everything runs on your machine: whisper.cpp turns speech into text, Piper reads answers aloud, and no audio leaves your computer or is kept.

### Set up

- Install whisper.cpp with `sudo pacman -S whisper-cpp`, and Piper with `uv tool install piper-tts` (or the AUR's `piper-tts-bin`).
- **Settings → Voice** shows what VibeForge found. It downloads speech models and voices from Hugging Face and gives you a line to try dictation on. Models that Omarchy's Voxtype already downloaded are found too.

### Dictate

- Hold <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Space</kbd> and speak, then let go. Or tap it to keep listening and tap again to finish. Every message box also has a mic button.
- The words land where you last clicked: a chat, a terminal in Code, or the launch bar. They wait there for you to read and press Enter. Settings can send them straight away instead.
- Whisper is told the names of your agents, routines, CLIs and workspace files, so it spells them right.

### Talk to agents

- Start with a name: "Atlas, add tests for the scheduler." goes to Atlas's latest chat, whatever has focus.
- When you've spoken to an agent, its answer is read back to you: the first paragraph (the default), all of it, or nothing. Each agent can have its own voice. Start talking to cut the answer short.
- Claude Code and Codex answers are read from their own session logs. Other CLIs say when they finish and what changed.
- <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>Space</kbd> starts a hands-free conversation. Pause and it sends; the answer is read; then it listens again.
- Commands start with "Forge": "Forge, send", "Forge, new task: fix the login page", "Forge, run the nightly routine", "Forge, go to tasks", "Forge, stop listening".

### From anywhere on the desktop

- `vibeforge --voice start|stop|toggle|cancel|converse` reaches the open window in a few milliseconds.
- **Settings → Voice → Add to Hyprland** binds hold <kbd>Super</kbd>+<kbd>Alt</kbd>+<kbd>V</kbd> to talk and <kbd>Super</kbd>+<kbd>Alt</kbd>+<kbd>T</kbd> for a conversation. It backs up your bindings file first.
- While VibeForge is in the background, a short tone marks the start and the end, and results arrive as notifications.

All the new text is in the seven languages.

**Update:** use Help → Update to 0.5.0, or rerun `curl -fsSL https://vibe-forge.net/install | bash`.

## [0.4.0] - 2026-09-25

An Omarchy look for VibeForge and its website.

### The look

- The app is restyled after omarchy.org and the Omarchy desktop. It has square corners, JetBrains Mono for text and Geist for headings (both come with the app), and flat panels with one-pixel borders.
- Buttons are solid accent colour, status dots are pixels, and loading shows a blinking block cursor.
- The accent gradient is only on the edges of menus and dialogs. Hover, press and focus look the same as before.
- A new pixel-art mark (a V with a spark) is now the app icon and the logo in the rail. The pixel art takes its colours from your theme.

### A new Home

- The Home screen shows the pixel wordmark, the date and time, and one sentence on what is running and what waits for review. Buttons with their shortcuts open a workspace, start an agent or start a quick chat.
- A row of stats shows what is live, what waits for review, runs over the last 14 days as a block chart, and your routines.
- New installs see three numbered setup steps.
- Your workspaces open in one click, and the coding CLIs VibeForge found are listed like `which` output.
- Home is translated into all seven languages.

### Fixes

- If your git config sets `color.ui = always`, run snapshots and review diffs no longer fill up with colour codes.
- The file tree shows `~` paths, like the rest of the app.

### The website

- https://vibe-forge.net has been rebuilt to match. It has real screenshots, a theme switcher (press T) and a new social image.

**Update:** use Help → Update to 0.4.0, or rerun `curl -fsSL https://vibe-forge.net/install | bash`.

## [0.3.0] - 2026-09-25

The first versioned release. From here on, VibeForge tells you when a new one is out and updates itself in a terminal you can watch.

**New**

- **Updates in the app.** VibeForge checks GitHub for a newer release when it starts and every 6 hours (turn it off in Settings → Updates). When one is out, Help gets a dot; Update shows these notes, runs the update and restarts.
- **Seven languages.** English, Deutsch, Español, Français, Português (Brasil), 日本語 and 简体中文, following your system language, or pick one in Settings → Appearance. The tour, menus, tooltips and empty screens are translated so far.
- **Diagnostics.** Help → Copy diagnostics copies your versions, a few settings and the end of VibeForge's own log, ready to paste into a bug report. The log never holds your prompts or terminal output.

**Fixed**

- Closing the last terminal in a workspace now closes it, instead of starting a new shell in its place.
- Restart and Close on a pane whose program exited respond to clicks again.
- Tooltips, notifications and menus no longer hide behind the browser dock.

**Install or update**

```bash
curl -fsSL https://vibe-forge.net/install | bash
```

The installer now installs the newest release rather than the latest commit.

[Unreleased]: https://github.com/L0nE-F0x/VibeForge/compare/v4.15.0...HEAD
[4.15.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.15.0
[4.14.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.14.0
[4.13.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.13.2
[4.13.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.13.1
[4.13.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.13.0
[4.12.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.12.0
[4.11.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.11.1
[4.11.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.11.0
[4.10.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.10.1
[4.10.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.10.0
[4.9.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.9.0
[4.8.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.8.2
[4.8.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.8.1
[4.8.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.8.0
[4.7.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.7.1
[4.7.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.7.0
[4.6.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.6.1
[4.6.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.6.0
[4.5.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.5.1
[4.5.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.5.0
[4.4.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.4.0
[4.3.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.3.0
[4.2.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.2.0
[4.1.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.1.2
[4.1.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.1.1
[4.1.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.1.0
[4.0.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v4.0.0
[3.45.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.45.0
[3.44.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.44.0
[3.43.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.43.0
[3.42.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.42.0
[3.41.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.41.0
[3.40.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.40.1
[3.40.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.40.0
[3.39.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.39.0
[3.38.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.38.0
[3.37.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.37.0
[3.36.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.36.0
[3.35.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.35.0
[3.34.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.34.0
[3.33.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.33.0
[3.32.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.32.0
[3.31.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.31.1
[3.31.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.31.0
[3.30.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.30.0
[3.29.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.29.1
[3.29.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.29.0
[3.28.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.28.0
[3.27.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.27.0
[3.26.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.26.1
[3.26.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.26.0
[3.25.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.25.0
[3.24.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.24.0
[3.23.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.23.0
[3.22.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.22.1
[3.22.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.22.0
[3.21.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.21.0
[3.20.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.20.1
[3.20.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.20.0
[3.19.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.19.1
[3.19.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.19.0
[3.18.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.18.1
[3.18.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.18.0
[3.17.3]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.17.3
[3.17.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.17.2
[3.17.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.17.1
[3.17.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.17.0
[3.16.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.16.1
[3.16.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.16.0
[3.15.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.15.1
[3.15.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.15.0
[3.14.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.14.0
[3.13.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.13.0
[3.12.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.12.0
[3.11.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.11.0
[3.10.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.10.1
[3.10.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.10.0
[3.9.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.9.1
[3.9.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.9.0
[3.8.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.8.0
[3.7.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.7.2
[3.7.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.7.1
[3.7.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.7.0
[3.6.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.6.2
[3.6.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.6.1
[3.6.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.6.0
[3.5.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.5.0
[3.4.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.4.2
[3.4.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.4.1
[3.4.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.4.0
[3.3.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.3.1
[3.3.0]: https://github.com/L0nE-F0x/VibeForge/tree/v3.3.0
[3.2.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.2.0
[3.1.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.1.1
[3.1.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.1.0
[3.0.3]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.0.3
[3.0.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.0.2
[3.0.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.0.1
[3.0.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v3.0.0
[2.24.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.24.1
[2.24.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.24.0
[2.23.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.23.0
[2.22.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.22.0
[2.21.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.21.0
[2.20.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.20.0
[2.19.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.19.0
[2.18.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.18.0
[2.17.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.17.2
[2.17.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.17.1
[2.17.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.17.0
[2.16.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.16.0
[2.15.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.15.0
[2.14.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.14.1
[2.14.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.14.0
[2.13.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.13.0
[2.12.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.12.2
[2.12.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.12.1
[2.12.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.12.0
[2.11.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.11.0
[2.10.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.10.0
[2.9.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.9.0
[2.8.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.8.1
[2.8.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.8.0
[2.7.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.7.2
[2.7.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.7.1
[2.7.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.7.0
[2.6.2]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.6.2
[2.6.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.6.1
[2.6.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.6.0
[2.5.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.5.0
[2.4.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.4.0
[2.3.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.3.1
[2.3.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.3.0
[2.2.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.2.0
[2.1.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.1.1
[2.1.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.1.0
[2.0.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v2.0.0
[1.3.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v1.3.1
[1.3.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v1.3.0
[1.2.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v1.2.0
[1.1.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v1.1.0
[1.0.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v1.0.0
[0.8.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v0.8.0
[0.7.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v0.7.0
[0.6.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v0.6.0
[0.5.1]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v0.5.1
[0.5.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v0.5.0
[0.4.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v0.4.0
[0.3.0]: https://github.com/L0nE-F0x/VibeForge/releases/tag/v0.3.0
