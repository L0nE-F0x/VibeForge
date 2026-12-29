# VibeForge Comprehensive Engineering & Product Strategy Overhaul — Progress Ledger

**Baseline:** VibeForge `v4.12.0` (`20142714`, branch `vibeforge/comprehensive-product-overhaul`)  
**Started:** 2026-12-29  
**Principles:** Honors `docs/principles.md` (local signed-in CLIs, zero cloud API keys, zero telemetry, plain-text local storage preserving unknown fields, opt-in networking, strict App Lock / Step-Up / Strict Offline / Protected Paths / Secret Scrubbing / Streamer Mode / Read-Only enforcement, human-triggered execution & explicit Apply).

---

## 1. Existing Feature Inventory (v4.12.0)

| Subsystem | Core Implementation | Key Capabilities at v4.12.0 |
| --- | --- | --- |
| **Runtime, Main Process & Storage** | `electron/main.ts`, `electron/ipc.ts`, `electron/tray-controller.ts`, `src/core/store/`, `src/core/run-storage.ts`, `src/core/snapshots.ts` | Electron 45 + React 19 + Vite 8, `vf:call` IPC, plain-text YAML/Markdown/JSON under `~/.config/vibeforge`, SQLite `RunIndex` with FTS, hidden `refs/vibeforge/runs/` git snapshots, `.saved` corruption protection (`JsonFiles`), `ReadCache`. |
| **Terminals, PTY Host & Code View** | `electron/pty-host.cjs`, `electron/terminal-capture.cjs`, `electron/scrollback-file.cjs`, `src/ui/components/Terminal.tsx`, `src/ui/views/Code.tsx`, `src/ui/views/code/*`, `src/ui/webgl-pool.ts` | Standalone Node PTY host + headless xterm mirrors, WebGL pool (10 slots), split/tiled/one-row terminal layouts, up to 4 side-by-side workspaces (`Ctrl+Click`), OSC 8/file link resolution, secret scrubbing, ShellRecorder, SessionTracker, ZERG MODE (`SwarmWatch`). |
| **Integrated Viewer & Files** | `electron/viewer-protocol.ts`, `src/core/service/viewer.ts`, `src/ui/views/code/PreviewPanel.tsx`, `FilesPanel.tsx`, `viewer/{Image,Media,Document,Model3D}Viewer.tsx` | Token-gated streaming `vf-viewer://`, images/video/audio/PDF/HTML/Markdown/JSON/CSV/code/3D (`.stl`/`.obj`/`.glb`), Expand (`F`) & Fullscreen (`Shift+F`), `vibeforge show`, file tree with path insertion. |
| **Browser & Code Side Browser** | `electron/browser.ts`, `electron/dock.ts`, `src/core/browser-store.ts`, `src/ui/views/Browser.tsx`, `DockPanel.tsx` | Dedicated multi-tab Chromium `persist:browser` with sleeping tabs, Quick Tab Search, Bookmarks bar, Recently closed, dictation, PiP, right-click menu, plus per-workspace `persist:dock` side browser in Code. |
| **CLI Orchestration & Inter-Agent Messaging** | `src/core/service/messages*.ts`, `scripts/talk.mjs`, `electron/control.ts`, `src/core/replies.ts`, `electron/replies.ts` | `vibeforge who/tell/inbox/task/apply/show/remember/viby`, mid-turn messaging for Claude/Codex/Agy, durable `inbox.json`, who-waits-on-whom & cycle detection, configurable/unlimited message limits. |
| **Agents, Skills, Tasks, Routines, Runs & Chat** | `src/core/service/{library,tasks,routines,runs,chats,turns}.ts`, `src/ui/views/{Agents,Skills,Tasks,Routines,Runs,Chat,Home}.tsx`, `DiffReview.tsx` | Saved agents with briefs/memory/proposals/skills/allowed folders, git worktree task & routine copies, unified diff review with inline notes & partial Apply, cron/interval scheduler, folder turn queueing, run history & FTS search. |
| **Viby, Watch, Voice, Proactive Calls & RambleVibes** | `src/core/orchestrator.ts`, `src/core/service/{orchestrator*,planner-session,watch,proactive-voice,rambles}.ts`, `electron/{voice,speech,call,proactive-voice,computer-use}.ts` | Voice/text orchestrator with warm Claude planner, durable `VibyObjective` ledger, Keep Watch, Proactive Voice calls, local whisper.cpp/sherpa-onnx STT + Piper TTS + Silero VAD, Hyprland/X11/in-app computer use, offline mobile RambleVibes. |
| **Local AI** | `src/core/local.ts`, `src/core/local-server.ts`, `src/shared/local.ts`, `src/ui/components/LocalCard.tsx` | Keyless OpenAI-compatible local/LAN/Tailscale server support (`llama.cpp`, Ollama, LM Studio, custom), OpenCode/Claude/Codex harnesses, Cloud/Local switch, independent Viby routing. |
| **Sync, Phone Companion & Desktop Remote** | `src/core/sync/*`, `electron/{sync*,companion,remote,phone-screen}.ts`, `src/core/{companion*,remote*}.ts`, `companion/*`, `android-widget/` | Private pinned Syncthing v2.1.7 workspace/library/pooled-token sync, Tailscale Serve Phone PWA + Android widget, Desktop-to-Desktop Remote view with on-demand `wayvnc` screen streaming. |
| **Security, Privacy, Settings & Omnibox** | `electron/security.ts`, `src/core/security.ts`, `src/ui/views/Settings.tsx`, `src/ui/components/Switcher.tsx` | App Lock (`scrypt` + polkit/fprintd), Step-Up Auth, Emergency Lockdown, Streamer Mode, Protected Paths, Secret Scrubbing, Audit Log, Strict Offline, OS Keyring, `Ctrl+K` Switcher, 7-language i18n. |

---

## 2. Systematic Audit Findings (Performance, Reliability, Security & UX)

### Performance & Resource Bottlenecks
1. **Window focus & palette repaint storms** (`electron/main.ts`, `electron/tray-controller.ts`): `refreshPalette()` re-reads theme files and broadcasts IPC unconditionally on every Hyprland window focus; `tray.refreshHost()` spawns `dbus-send` on every focus; `tray.sync()` reads `autostart` synchronously; `refreshPalette()` runs twice on theme save and `watchConfig`.
2. **Redundant writes & uncached layouts** (`src/core/service/workspaces.ts`, `src/core/store/config.ts`): `selectWorkspace()` performs 4 synchronous `fsyncSync`s even when `lastWorkspaceId` is unchanged; `readLayout()` bypasses `ReadCache`.
3. **2.5 MB live scrollback reads & `"working"` IPC storms** (`src/ui/components/RunDetail.tsx`, `src/core/runs.ts`, `src/ui/api.ts`, `src/core/service/runs.ts`, `routines.ts`): `RunDetail` re-reads up to 2.5 MB `scrollback.txt` synchronously on every `"working"` flip while a `<LiveTerminal>` is already mounted; `useTasks` & `useRoutines` refetch globally on every `"working"` flip; `markAllOpened` & `indexMissingText` commit SQLite one run per transaction; `storageSummary` walks thousands of files synchronously ignoring `RunDesk.sizes`.
4. **Double 13-regex TUI secret scrubbing & O(N × PIDs) `/proc` storms** (`src/shared/secret-scrub.ts`, `electron/scrollback-file.cjs`, `src/core/external-sessions.ts`, `electron/pty-host.cjs`): `scrubShown` runs all 13 regexes a second time on every ANSI-colored TUI line; `SessionTracker` scans all OS `/proc` entries once *per* unresolved session; `pty-host.cjs` scans all `/proc` entries every 100 ms per draining session.
5. **Terminal resize reflows, WebGL pool starvation & ZERG MODE idle polling** (`Terminal.tsx`, `Code.tsx`, `useWorkspacePanes.ts`, `swarms.ts`, `electron/swarm.ts`): `fit.fit()` runs unthrottled on every frame during divider drags; hidden panes behind a maximized pane keep `active={true}` holding `WebglPool(10)` slots; `forget(workspaceId)` leaks pane runtime maps; `SwarmWatch` polls every 700 ms even when only plain bash shells are open.
6. **Viby hot-path sync I/O, 1-slot warm pool, dead `onEarlySay` & Piper/Sherpa overhead** (`orchestrator.ts`, `planner-session.ts`, `orchestrator-repair.ts`, `speech.ts`, `sherpa.ts`): `OrchestratorDesk.view()` runs `readdirSync` + up to 50 `statSync` calls per emission; `PlannerSessionPool` holds only 1 slot and drops on thread switch; `onEarlySay` fails on cold/image Claude, Codex (`thread.started`), and Grok (`system`); Piper reloads 60–120 MB ONNX per sentence; Sherpa unpacks 1M+ `*args` Python floats per utterance; `probeLocalServer` double-timeouts dead hosts.
7. **Companion/Remote & UI bottlenecks** (`companion-http.ts`, `remote-client.ts`, `Settings.tsx`, `Switcher.tsx`, `Home.tsx`, `PreviewPanel.tsx`): `companion-http.ts` reads 33 static files synchronously without caching, rebuilds `MainText` every 2 s, and builds full JSON before `304`; `RemoteClient` uses sync `gunzipSync` and `touchSeen` fsyncs every 2.5 s; `SettingsView` blocks on `security.status` and runs 20 `getBoundingClientRect()` calls per scroll event; `PreviewPanel` runs ~880 `realpath`/`stat` calls per filmstrip step + N thumbnail IPCs.

### Reliability, Security & Data-Safety Bugs
1. **Shell CLI folder-move breaks reply & arrival lookup** (`docs/todo.md` #1; `messages-answers.ts`, `messages.ts`, `messages-delivery.ts`, `electron/replies.ts`): `session.programCwd` overrides startup `run.cwd`, breaking end-of-turn answers when a CLI `cd`s mid-turn.
2. **Omarchy multi-account `CODEX_HOME` security/isolation bypass & missing `LEAD_COMMANDS`** (`orchestrator.ts:1223`, `replies.ts:240`, `engines.ts:281,292`): `codexHasGlobalAgentsMd()` ignores `omarchy-agent-account-home codex`; `LEAD_COMMANDS` omits `"show"` / `"view"`.
3. **Sync-during-run attribution & destructive restore** (`docs/todo.md`; `sync/desk.ts`, `snapshots.ts`, `core.ts`): Peer Sync edits arriving during a run are attributed to the run and reverted by *Put files back*.
4. **Library Sync drops Agent launch defaults** (`sync/library.ts`): `AGENT_SECTIONS` omits `model`, `effort`, `cliMode`, `agyOrchestrator`.
5. **Computer Use `zoom` click coordinate corruption & clipboard wipe** (`electron/computer-use.ts`): `zoom` discards crop origin (`cropX`, `cropY`), scaling clicks across the whole monitor/viewport; `pasteText()` destroys binary/image clipboards via `wl-copy --clear`.
6. **Viby `ramble-send` active-turn data loss & corrupt JSON clobbering** (`team-service.ts`, `orchestrator.ts`, `rambles.ts`, `proactive-voice.ts`, `remote-machines.ts`): `ramblesAdapter` unwired + `ramble-send` deletes the ramble while `thinking` skips sending; corrupt `viby-proactive.json`, `rambles/inbox.json`, and `remote.json` silently overwrite user data.
7. **OpenCode multi-session interleaving, Codex >48h ZERG MODE drop, Routine engine override & `onPaneInput` pre-Enter reset** (`electron/replies.ts`, `electron/swarm.ts`, `routines.ts`, `copy-pick.ts`).
8. **Viewer 3D wireframe `gl.LINES` bug, OS fullscreen desync, broken relative Markdown links, symlink `"Reveal in Files"`, `Dock` live policy sync, and `Orchestrator.tsx` `"Show earlier"` scroll-anchor typo + unlocalized strings**.
9. **Test home isolation leaks** (`docs/todo.md`): Bare `os.homedir()` in `src/core/service/*` reads developer's real `~/Projects`, `~/AI`, `~/.lmstudio`, `~/.codex`.
10. **Pooled token usage hides `waitingMachines`** (`Usage.tsx:295`) when `>= 1` machine is pooled; Dictation lacks Silero VAD + `phantom()` filter; concurrent Proactive Voice events drop speech & clobber bindings.

---

## 3. Product Strategy Analysis — Top 10 Ranked New Features

| Rank | Feature | Core User Pain Solved | Strategic Differentiation & Expected Impact |
| --- | --- | --- | --- |
| **#1** | **Interactive Review Studio** (Split & Intraline Diffs, Range Notes, Context Expansion, Routine Copy Review & One-Click "Continue with Notes") | Unified-only diffs miss subtle edits; `Send to…` is dead on finished Tasks/Runs; isolated Routine copies have no diff review/partial Apply. | Closes the entire review → iterate loop across Tasks, Runs, Routines, and Viby copies in one click. |
| **#2** | **Task Pipelines & DAG Dependencies** (`blockedBy`, Explicit Queue-on-Deps, Checklists & Upstream Handoff) | Tasks are isolated islands with no sequencing, checklists, or context sharing across multi-agent stages. | Turns the Task board into a plain-text YAML multi-agent workflow engine while keeping human-triggered execution. |
| **#3** | **Workspace Playbooks & Managed Companion Services ("Dev Stacks")** | Dev servers/watchers live in ad-hoc bash panes with no health/port chip or one-click error-to-CLI forwarding. | Auto-discovers repo scripts + `.vibeforge/playbook.yaml`, surfaces localhost URLs & forwards crash logs straight to CLIs. |
| **#4** | **Side Browser & Viewer Dev-Loop Bridge** (Console/HTTP Error Capture, Responsive Presets, In-Context Viewer Search & Line-Quote to CLI) | Feedback between Side Browser/Viewer and coding CLIs is strictly one-way; `Dock` lacks zoom, mobile/tablet presets, hard reload & find. | Closes the full-stack visual debugging loop (`CLI → Browser/Viewer → Error/Line Quote → CLI`). |
| **#5** | **Live File Watcher, Git-Aware `FilesPanel`, `Ctrl+P` Quick File Finder & Live Viewer Hot-Reload** | `FilesPanel` is stale with no Git `M`/`A`/`U` badges or fuzzy jump; Viewer doesn't hot-reload agent outputs. | Real-time file tree + git status + instant `Ctrl+P` to Viewer + live artifact hot-reload preserving zoom/scroll. |
| **#6** | **Command-Aware Power Terminals** (Rich Highlight-All Search, Command Prompt Jumping, Spatial 2D Pane Focus, Font Zoom & Subfolder Headers) | Search hijacks selection for 1 hit; manual scrolling to previous commands; 1D-only pane cycling; monorepo shells lack subfolder context. | Ghostty/Warp-grade terminal ergonomics with 100% native PTY/TUI compatibility. |
| **#7** | **Universal Skill & Instruction Bridge** (`SKILL.md` / `.claude/skills` / `.agents/skills` Import-Export, Context Budget Meter & Duplicate) | Skills are siloed from local/repo `SKILL.md` directories; no visibility into Agent preamble token budget; no duplicate button. | Makes VibeForge the open hub for `SKILL.md` libraries and prevents context bloat. |
| **#8** | **Keyless Local & Remote-GPU AI Expansion** (`Pi` Harness, 3-Slot Warm Planner Pool, Multi-Engine Streaming `onEarlySay` & Colab/Tailscale Studio) | `Pi` isn't a Local AI harness; remote Colab/vLLM servers time out and miss `max_model_len`; 1-slot warm pool dies on thread switch. | Keyless local/Colab GPU coding with `Pi` + dramatically faster Viby text and voice turns. |
| **#9** | **Workspace & Agent Local Token Attribution + Pooled Usage Diagnostics** | Usage shows totals per CLI/model, never *which workspace* burned the quota; pooled usage hides waiting peers. | Instant local per-project token visibility with Streamer Mode masking and zero telemetry. |
| **#10** | **Scoped `Ctrl+K` Omnibox, Instant Settings Search & Desktop Remote / Phone Diff + Launch Parity** | `Ctrl+K` floods with old Viby threads; 19 Settings cards are unsearchable; Remote/Phone lack launch options and diff review/Apply. | Instant keyboard navigation across desktop + full launch → steer → diff-review → apply parity on Laptop & Phone. |

---

## 4. Measurable Before / After Metrics

### Build Bundle Sizes (Vite Production Build, decimal kB)
| Asset | Baseline (v4.12.0) | After Overhaul (all 10 features + optimizations) | Delta |
| --- | --- | --- | --- |
| `dist/assets/index-*.js` (raw / gzip) | `1,650.02 kB` / `485.82 kB` | `1,679.56 kB` / `494.39 kB` | `+29.54 kB` (`+1.8%`) / `+8.57 kB` (`+1.8%`) |
| `dist/assets/index-*.css` (raw / gzip) | `198.38 kB` / `38.94 kB` | `205.69 kB` / `40.05 kB` | `+7.31 kB` (`+3.7%`) / `+1.11 kB` (`+2.9%`) |
| `dist-electron/main.js` (raw / gzip) | `2,761.54 kB` / `861.01 kB` | `2,830.97 kB` / `881.79 kB` | `+69.43 kB` (`+2.5%`) / `+20.78 kB` (`+2.4%`) |
| `dist-electron/preload.js` (raw / gzip) | `0.86 kB` / `0.49 kB` | `0.85 kB` / `0.50 kB` | `-0.01 kB` (`-1.2%`) / `+0.01 kB` |

### Micro-Benchmarks (`tests/unit/overhaul-benchmarks.test.ts`)
| Benchmark | Baseline (v4.12.0) | After Overhaul | Improvement |
| --- | --- | --- | --- |
| `scrubSecrets` (5,000 ANSI TUI lines) | `6.61 ms` | `3.31 ms` | **2.00× faster** (`-49.9%`) |
| `resolveProcessSessionId` (4 sessions × 500 PIDs) | `2,000` `readEntry` calls (`0.57 ms`) | `500` `readEntry` calls (`0.11 ms`) | **4.0× fewer reads / 5.2× faster** |
| `40` SQLite `RunIndex` updates (individual vs batched txn) | `2.13 ms` (40 txns) | `1.84 ms` (1 batched txn) | **40× fewer commits (`-13.6%`)** |
| `splitPatch` + `parseFileDiff` (35 files, 3,395 rows) | `4.55 ms` | `3.02 ms` | **1.51× faster** (`-33.6%`) |

---

## 5. Phased Implementation Tracker

- [x] **Phase 0**: Bootstrap worktree (`npm ci`, Syncthing v2.1.7), verify baseline typecheck/lint/build, add baseline benchmarks, write progress ledger.
- [x] **Phase 1**: Core runtime, storage, terminal/PTY pipeline, sync, snapshots & CLI messaging/reply optimizations + reliability fixes.
- [x] **Phase 2**: Viby warm pool & streaming `onEarlySay`, Voice/Piper/Sherpa/VAD, Computer Use `zoom`/clipboard, Viewer/Browser fixes & **Feature #8** (`Pi` Local AI harness + Colab GPU Studio).
- [x] **Phase 3**: **Feature #1** (Interactive Review Studio — split/intraline diffs, range notes, context expand, Routine copy review, Continue with notes) & pre-launch Model/Effort/Mode UI parity across Agents, Tasks, Routines & Chat.
- [x] **Phase 4**: **Feature #2** (Task Pipelines, DAG Dependencies, Checklists & Upstream Context Handoff) & **Feature #7** (Universal `SKILL.md` Bridge + Context Budget Meter + Duplicate).
- [x] **Phase 5**: **Feature #3** (Workspace Playbooks & Companion Services), **Feature #5** (Live File Watcher, Git-Aware Files, `Ctrl+P` Quick File Finder & Viewer Hot-Reload) & **Feature #6** (Command-Aware Power Terminals).
- [x] **Phase 6**: **Feature #4** (Side Browser & Viewer Dev-Loop Bridge), **Feature #9** (Workspace Token Attribution & Pooled Usage Fixes) & **Feature #10** (Scoped `Ctrl+K` Omnibox, Settings Search & Remote/Phone Diff + Launch Parity).
- [x] **Phase 7**: Documentation/guidance sync (`CHANGELOG.md`, `README.md`, `docs/*`, `Tour.tsx`, 7-language i18n), before/after benchmarks, full `typecheck`, `lint`, `coverage`, `build`, `smoke`, repeated E2E validation, and final report.

---

## 6. Final Validation Summary

- **`npm run typecheck`**: PASS across all 5 TypeScript configs (`tsconfig.json`, `tsconfig.node.json`, `tsconfig.scripts.json`, `tsconfig.js.json`, `tsconfig.companion.json`), 0 errors.
- **`npm run lint`**: PASS across 1,067 files, 0 errors (0 new warnings; 1 pre-existing warning in untouched `tests/unit/over-page.test.ts`).
- **`npm run coverage`**: PASS — **347/347 test files, 5,425/5,425 tests** (including real PTY host & two-Syncthing sync), clearing **every global and per-file coverage threshold** in `vitest.config.mts` (`Statements: 69.62%`, `Branches: 63.70%`, `Functions: 58.05%`, `Lines: 72.63%`).
- **`npm run build`**: PASS (Vite 8 client + main + preload production build).
- **`TMPDIR=/tmp SMOKE_HEADLESS=1 npm run smoke`**: PASS (`11/11` headless Electron checks).
- **New E2E regression suite (`e2e/product-overhaul.e2e.ts`)**: PASS **2/2 consecutive runs** (`2.67s`, `2.57s`; 0 page errors, 0 blocked requests).
- **Affected existing E2E suites**: PASS **4/4 files, 7/7 tests** (`e2e/file-viewer.e2e.ts`, `e2e/code-panes.e2e.ts`, `e2e/agy-orchestrator.e2e.ts`, `e2e/task-page.e2e.ts`).
