# To do

What's next. What shipped is in `CHANGELOG.md` (4.15.0, 2026-12-31, is the latest release), and what has been verified, and how, is in `status.md`.

## Next: Viby and several CLIs at once

The plan is in [viby-orchestration.md](viby-orchestration.md). Parts 1 and 2 shipped in 4.3.0, parts 3 to 6 in 4.4.0.

- [x] The answer at the end of a turn from a CLI in a shell that has moved to another folder meanwhile: reply lookup now checks both startup `run.cwd` and live `programCwd`.
- [ ] Messages during a turn for Copilot CLI, OpenCode, Kimi Code and Grok Build, once tried.

## Shipped in 4.15.0

- [x] Multi-account support with one-click switching (**Settings → Accounts**, **Code** toolbar pills, **Plan limits**, and **Ctrl+K**) for **Claude** (`CLAUDE_CONFIG_DIR`), **OpenAI / Codex** (`CODEX_HOME`), **Google · Gemini CLI** (`GEMINI_CLI_HOME`), plus extensible **Grok**, **Kimi**, and **Copilot**, with seamless idle-pane handoff, busy-pane protection + **Move** chip, open-shell shims, zero single-account footprint (no credential reads until 2+ accounts exist), and honest **Switch login in terminal** helper for **Google · Antigravity CLI**.

## Shipped in 4.14.0

- [x] Viby carries a request with several parts through to the end, and reports in plain words.

## Shipped in 4.13.2

- [x] Release closed terminal buffers, bound Viewer rendering and session log reads, and stop background browser error capture.
- [x] Cancel queued tasks on completion and serialize changes to a review copy.
- [x] Keep uncertain external sessions open, distinguish agent preambles during recovery and read past oversized planner events.

## Shipped in 4.13.1

- [x] Exclude build caches from the workspace file watcher and keep source edits visible in **Files** and the **Viewer**.
- [x] Summarize CLI menus safely when the question is missing or a single line is too long.

## Shipped in 4.12.0

- [x] Integrated **File Viewer** in Code (`Ctrl+Alt+V`) replacing Preview with token-gated streaming via `vf-viewer://` (HTTP byte-range seeking, live App Lock & Protected Paths enforcement, isolated SVGs & sandboxed HTML), premier image controls (fit, `1:1`, cursor-anchored zoom, pan, 90° rotate, backdrops, Copy image, filmstrip), video/audio, native PDF, Markdown, JSON, CSV/TSV, syntax-highlighted code, interactive 3D models (`.stl`, `.obj`, `.glb`), zero-reflow full-interior **Expand** (`F`) and **Fullscreen** (`Shift+F`).
- [x] Native `vibeforge show` CLI command (`--expand`, `--fullscreen`, `--focus`, `--title`, `--line`, galleries) and effortless Viby voice-to-viewer control (*"show that in the viewer"*, *"expand the viewer"*, *"next image"*, `inspect(artifacts|viewer)`, smart conversational resolution with ambiguity handling, Files right-click **Open in Viewer**, and one-click **View** chips on agent notes).
- [x] Unambiguous active-Watch targeting (omitted target, `"active watch"`, exact or stale Watch UUID), lossless 5-toggle Watch permission parsing & verification, live `WatchForm` IPC prop sync without Save clobber, and Watch permission toggle chips on confirmation cards.
- [x] Reliable Watch auto-approval for CLI command approval prompts (`"Run this command."` → `"1. Yes, run this command"`) across narrow multi-pane layouts, ticking status clocks, Codex Watch side-turn schemas, already-waiting prompts when `prompts` turns on, pressing-prompt wake reserves, fail-closed safe-command fallback, and persisted Auto-reply across resumed PTYs.
- [x] Durable multi-step objective continuation across diagnostic reads, plan approvals, recoverable partial skips, and OOM `HOST_STOPPED` crash recovery without repeating completed side effects, paired with 10-state verified postconditions and grounded reporting.
- [x] Multi-agent same-folder session identity via per-PID open FDs/argv and prompt-matched disk recovery, cross-agent `--last`/`--continue` hijack prevention, conversation-lock detection/recovery, and deterministic 1-to-1 Code pane reattachment preserving `(model, effort, cliMode, paneId)`.
- [x] Workspace-scoped `stop` (`closePane=true` + bounded exit wait) and native `workbench` `close-panes` (`exited|idle|stale|all`) clearing stale/exited/folder-trust panels without affecting other workspaces, plus cross-engine model validation, model-to-engine inference, saved Agent `(model, effort, cliMode)` propagation, and workspace spec file discovery.

## Shipped in 4.11.1

- [x] **Code**'s collapsed Workspaces sidebar preserves active filters, sorting, grouping, search and category tabs across repeated collapse/expand and narrow-stage transitions.
- [x] Full workspace right-click and keyboard (`Shift`+`F10` / Menu key) context menus and actions (side-by-side, Start with agent, Open folder/branch/copy setup, Sync, Mute/Unmute, Rename, Categories, New category and Remove) work in the collapsed Workspaces strip, positioned beside the strip without clipping.

## Shipped in 4.11.0

- [x] Faster, lighter multi-tab **Browser**: async background session/icon saves, icon-free live IPC snapshots, dedicated rail audio event, hidden-view render pause, incremental history index and address-bar suggestion debounce.
- [x] Configurable idle tab sleep (**15 min**, **30 min** default, **1 hour**, **2 hours**, **Never**), automatic 10-tab awake background cap, one-click **Sleep idle tabs now** (also via Viby), and awake/asleep + approximate memory summary in **⋯**.
- [x] **Quick Tab Search** (`Ctrl+Shift+A`), optional **Bookmarks bar** (`Ctrl+Alt+B`, drag to reorder, right-click rename/remove), bookmark search and inline rename in the drawer, and a **Recently closed** tabs list in History and Quick Tab Search.

## Shipped in 4.10.1

- [x] Notifications, reminder cards and Viby's announcements show on top of a live web page, in the **Browser**, Code's side browser and full screen, without resizing it.
- [x] **New tab** in the **Browser** sits right of the last tab and stays in reach when the strip is full.

## Shipped in 4.10.0

- [x] Native headless Viby orchestration across workspaces, categories, branches, saved agents (including `drop-proposal`, keeping `keep-proposal` user-only), routines (`apply`/`discard`), tasks (`say`, partial `apply`), runs (`restore`), workbench layouts, cut-off sessions, RambleVibes, and rich `inspect` queries ([viby-headless-orchestration.md](viby-headless-orchestration.md)).
- [x] Pre-card and bulk per-session **Auto-reply** (`talk` `auto-reply`/`stop-auto-reply`/`draft`/`dismiss`, `start` `autoReply: true`, desktop **Running** toggles, and Phone Companion `POST /api/orchestrator/autoReply`), strictly independent of **Keep watch** and surviving follow-up `tell` messages and status card trims while clearing on App Lock.
- [x] Planned-start (`new:<startStepId>`) runtime session substitution chaining newly launched CLIs into downstream `watch`, `talk`, and `tell` steps in one plan, plus duplicate-instance `#1`/`#2` ordinal and handle targeting with bulk set expansion.
- [x] Durable `VibyObjective` ledger, expanded in-loop execution and post-**Go** continuation, authoritative postcondition verification, verified spoken/written completion reports (distinguishing *"started and working"* from *"finished"* with zero raw capture receipts), and full Phone Companion reconnect parity across all seven languages.

## Shipped in 4.9.0

- [x] **Unlimited** under **Settings → Agents together → Messages before you step in**, for CLIs that write to each other or to Viby through a long session.

## Shipped in 4.8.2

- [x] **Show terminals in one row** in Code's toolbar: arrange two or more terminal panes in a single workspace side by side in equal vertical columns while preserving live shells, focus and scrollback, alongside **Tile terminals** for three or four panes.
- [x] Eliminated the Codex 0.180 `-c/--config is deprecated for model_reasoning_effort` startup warning by using `-p vibeforge-effort-<level>` profile overlays (`$CODEX_HOME/vibeforge-effort-<level>.config.toml`, leaving `config.toml` untouched) for interactive Codex sessions and `--effort` / `--web-search` for `codex exec` when supported.

## Shipped in 4.8.1

- [x] Core-to-UI performance optimization across startup, terminal secret scrubbing and PTY polling, incremental SQLite watchers, demand-driven `SwarmWatch`, batched task/routine/chat/workspace/snapshot/Git operations, stat-cached and coalesced `OrchestratorDesk` I/O, `QueryCache` structural sharing, boundary-safe `RunOverview` tail masking, and renderer code-splitting with idle preloading (`-246.24 kB` raw / `-13.2%` off the initial entry bundle).

## Shipped in 4.8.0

- [x] The Browser as an everyday browser: site icons read with the page's own sign-in and kept, a right-click menu on pages, dictation into any page field and the address bar, a page that stays live while you dictate or ask Viby, playing in other views with rail controls and picture in picture, sleeping and reopened tabs, suggestions from this computer only, sign-ins that last over a restart, and bars for pop-ups, other apps, unsaved changes and name-and-password sites.

## Shipped in 4.7.1

- [x] Viby multi-step UI execution and automatic fresh-screenshot recovery for stale element IDs (`No captured element matched id:N`) and mid-batch UI transitions, plus interruptible `wait` steps, live `label:` / native-step preference, and hardened hard-stop/off-limits checks.
- [x] Viby follow-up synthesis recovery (session resets, malformed JSON, empty replies, terse-mode direct-answer guard), partial-failure clarity and humanized command chips, upfront Watch planner readiness with one-click switching, hardened relative/local Watch cutoff parsing with editable confirmation fields, and normalized `viby.md` bullet appends.

## Shipped in 4.7.0

- [x] Smart terminal link routing across Code side browser, dedicated VibeForge Browser, and system browser with right-click browser/file picker, OSC 8 `file://` + verified file/media path links, Code's side-panel **Preview** tab, and **Settings → Defaults** link preferences.
- [x] Streamlined Viby reliability and UI: unified **Keep watch** & **Proactive calls** dialog, calmer header with **More** (`⋯`) overflow menu, one-click localhost preview chips on agent notes, auto-opening loopback preview requests from linked CLIs, versioned rules & warm-session digest invalidation, removed stealth Haiku voice downgrade, and fixed intent/reflex/`untrackedRead`/`fullControl` blockers.

## Shipped in 4.6.1

- [x] Stopped proactive voice false alarms on CLIs running background commands or mentioning prose words like "confirm"/"permission" above an open input box, and replaced the oversized bottom-colliding call card with a compact, discrete top-right HUD.

## Shipped in 4.6.0

- [x] Proactive voice calling integrated with Watch: three modes (**Off** default, **Important**, **Custom**), natural-language condition parsing with editable chips (reusable rules and per-Watch conditions), interruption gating (dedupe, grouping, quiet hours crossing midnight, cooldown, snooze, missed calls, live revalidation, verified milestones), closed-mic-by-default announcement card with **Accept & talk** / **Decline** / **Snooze** / **Open** / **End** controls, separate Step-Up-gated user-only `autoListen`, live-request approval binding, safe **Test proactive call**, notification fallback, seven-language localization, tour and website updates.

## Shipped in 4.5.1

- [x] Selectable and copyable Viby chat transcript text (multiline prompts, partial replies, code blocks, and agent updates) in both the full **Viby** view and the floating `Ctrl+Shift+O` panel via standard copy shortcuts or right-click **Copy**.

## Shipped in 4.5.0

- [x] HTML fullscreen in the built-in Browser view (`persist:browser`), plus `focus-window` desktop routing and action/surface error messages.
- [x] Reliable Enter after typing in Ghostty / Kitty-protocol TUIs under Hyprland + fcitx5, `submit=true`/`clear=true`, conditional `if=unchanged`/`if=failed` fallbacks, and faster desktop checks.
- [x] Mid-task voice steering on Viby calls (backchannels ignored, follow-ups steer/queue, explicit stops halt immediately).
- [x] One-step external session move (`adopt` + `inspect external-sessions`) across supported coding CLIs.
- [x] Headless machine commands (`command`) in Viby with fail-closed risk checks, background jobs, stop controls, interactive terminal detection, and **Settings → Viby** toggle.
- [x] Automatic concise plain-language reports in Viby (and on calls) when a CLI Viby started or messaged finishes a turn.

## Shipped in 4.4.0

- [x] Questions to Viby that stay open until they are answered, also over a restart.
- [x] Who waits on whom, in Viby's live state, `vibeforge who` and on the pane.
- [x] Viby on watch, from the window and the phone page.
- [x] Viby's own controls for all of this: start, change or stop a watch by asking, message several CLIs at once, change or take back a waiting message.

## Shipped in 4.3.0

- [x] Messages between CLIs go in at the next step of a busy Claude Code, Codex or Antigravity CLI, checked before and after they are typed.
- [x] An inbox for those messages that survives a restart, `vibeforge inbox`, and **Send** and **Withdraw** on the pane's title bar.
- [x] Twelve small fixes found while filming 4.2.0.

## Shipped in 4.2.0

- [x] **Unified saved agents inside the Code panel** ([design](agent-sessions-in-code-panel.md)): launch saved agents directly from Code's empty screen (one-click allowed-agent buttons + **Start with agent…**), right-clicking any CLI button, the toolbar, workspace right-click/`⋯` menu, fresh-shell hint bar, and **Agents → Open in Code**. Shared launch dialog supports in-place vs new review copy, explicit folder-access consent, already-running jump guard, opening message, CLI override, model, effort, mode, Antigravity Orchestrator, and Swarm (ZERG MODE). Pane layouts keep `agentId` + launch options across Restart/Continue, `cwdAllowed` is enforced in `startEngine`, Claude `allowVibeforge` flags work for saved agents, Phone launches open in Code, Agents defaults to **Brief** with live Code sessions at the top of **Runs**, and older chats stay readable on a trailing **Chats** tab.
- [x] **Antigravity Orchestrator effort fix**: fixed `asPlan()` dropping `cliMode`/`plannerModel`/`plannerEffort`/`executorModel`/`executorEffort`, added snake_case repair, applied generic `effort` to both roles on `agy-orchestrator`, stripped conflicting Via Lattea flags, matched `agy models` display labels on readback with 12 s timeout + one retry + explicit mismatch warnings.
- [x] **Phone Remote screen hardening & prominent buttons**: handshake and first-frame timeouts, `GET /api/screen` diagnostics on `1006` disconnects, 30 s ticket TTL, trimmed `Upgrade` header parsing, refusal logging, and labeled **Remote screen** / **Screen** buttons on **Home**, **Desk**, and **Viby**.

## Shipped in 4.1.2

- [x] Full-screen centered **Home** landing screen and edge-to-edge fullscreen PWA display on mobile companion.

## Shipped in 4.1.1

- [x] Vertical scrolling fix across all mobile companion panels, cached-boot auto-reload, and manual **Reload app** button in companion Settings.

## Shipped in 4.1.0

- [x] Ground-up **Mobile Companion PWA** UI/UX overhaul: persistent 4-tab bottom navigation (**Desk**, **Viby**, **RambleVibes**, **Settings**), direct **Desk** launch with live machine pill, Geist UI typography + JetBrains Mono terminals, two-row workspace cards, maximized **Session** terminal view, streamlined **Viby** composer dock & full-width plan cards, bottom-sheet confirmations, and offline app-shell caching.
- [x] **RambleVibes** (mobile companion only): offline voice/text capture stored per entry in IndexedDB with playback/WAV export, sub-settings for CLI/company, model, effort, target computer, auto-process on reconnect (default on), and audio retention, plus desktop & mobile Viby **RambleVibes** inbox with split workspace/new-project prompts, edit, Load in box, Send to Viby, and Undoable delete.

## Shipped in 4.0.0

- [x] Dedicated multi-tab **Browser** view on the rail (`persist:browser` partition) with omnibox search/autocomplete, bookmarks, searchable history, find in page, per-tab zoom, download prompts + Protected Paths blocking, DevTools toggle, open in system browser, session restore vs Ephemeral mode, and Viby default browser routing (Code's per-workspace Browser Dock preserved).
- [x] Optional Omarchy-style **Top rail** layout in **Settings → Appearance → Rail position** (`rail.position`), switching live without restarts and adapting views, popovers, overlays, narrow windows, all seven languages, and both tours.
- [x] Full pre-launch CLI configuration (`plannerModel`/`plannerEffort`/`executorModel`/`executorEffort`, `cliMode`) and saved-agent engine overrides across Viby `start`/`task`/`routine`/`chat`, with live CLI capability reporting and strict error rejection instead of silent fallback.

## Shipped in 3.45.0

- [x] Opt-in **Allow full Viby self-control** in **Settings → Viby** (off by default, Step-Up gated, high security posture risk, reset by **Emergency Lockdown**, Viby can only disable it).
- [x] First-class Antigravity CLI 1.5.32 **Orchestrator mode** (separate **Planner** and **Executor** models and effort levels) on saved **Agents**, in **Code** and **Chat**, in **Runs**, and in **Viby** (including pre-launch editing).
- [x] Skydive-style Omarchy computer use: persistent Wayland virtual pointer pooling, spatial diff feedback, desktop OCR `[#N]` indexing, full-res region `zoom`, `switch-workspace`, `wait-for`, `scroll` with `until=label:`, `wl-copy` auto-paste with clipboard restore, **Action pace**, **Pause when you move the mouse**, **Highlight actions on screen**, double-<kbd>Esc</kbd> stop pill, local multimodal vision with text-only fallback, Browser Dock/app look-ahead, up to 10 inspect rounds, and one-shot autonomous recovery.

## Shipped in 3.44.0

From an independent audit of 3.43.0 on 2026-12-20; the CHANGELOG's 3.44.0 section says what changed for people.

- [x] Apply keeps uncommitted work through folder renames and file/folder clashes, carries edits into renamed files, leaves a file saved during Apply alone, and writes each file whole.
- [x] Viby's computer use can't press VibeForge's own controls; typed commands with Enter, Ctrl+C and answers to approval prompts wait for Go; "mhm" never approves a risky plan; Stop ends a running plan; `cat .e*` is classed risky up front.
- [x] Routines don't run twice or come back after a pause; unreadable `routine-state.json` and Sync `state.json` are kept, not overwritten; Sync never carries `.git/commondir`.
- [x] Strict Offline stops the phone page; new pairings notify; more switches ask for the Step-Up passcode; Streamer Mode covers notifications, the tray and the Tasks page; secret scrubbing sees colour codes; CodeQL and real AUR checksums.
- [x] The release waits for the end-to-end suite; tests can't reach the real desktop or leave programs running.

## Shipped in 3.43.0

- [x] Dictation runs for up to 15 minutes, on the desktop and the phone, heard in pieces cut at its pauses, and finishes by itself at the limit with a note (founder, 2026-12-18: it stopped at 2:59).

## Shipped in 3.42.0

- [x] [Viby looks first](viby-performance.md#computer-use-on-omarchy): for a request about a desktop window, the planner gets a picture of it with the request, also of a window on another workspace, instead of taking a turn to look.
- [x] Viby says what it saw after a key, click or typing on Hyprland: something changed, nothing did, or it can't tell.

## Shipped in 3.41.0

- [x] [Keys that arrive on Omarchy](viby-performance.md#computer-use-on-omarchy): F8, number and numpad keys reach games and OBS as themselves. Viby can press a key in another window without switching to it, verifies workspace switches, sees the open windows when you ask for something on the desktop, and runs *“workspace 4, press F8”* at once.

## Shipped in 3.40.1

- [x] Viby's **Planned by** menu lists each CLI once, without the CLIs saved with their own model and effort, on the desktop, in Settings → Viby and on the phone.

## Shipped in 3.40.0

- [x] [Tidier detail panels](../README.md#start-from-an-overview): an agent in two columns with its chats behind the chat's title, a skill's agents beside its text, folded lists with letters, run and agent headers that fit a narrow window, Routines with each agent's picture and named buttons, a board that stacks, Remote that waits for you to choose a computer, and **CLI** in place of engine.

## Shipped in 3.39.0

- [x] [An overview in Agents, Skills, Routines and Runs](../README.md#start-from-an-overview) in place of an item you didn't choose, recent chats under Chat's message box, and a way back to the overview from anything open.

## Shipped in 3.38.0

- [x] [Reminders from Viby](../README.md#reminders) with a card over any view, a desktop notification and a chime, and [reactions](../README.md#reactions) to its answers that it learns from.

## Shipped in 3.37.0

- [x] [Resume a project, review a task and check schedules](../README.md#pick-up-where-you-left-off) from Home, show run outcomes and keep navigation within reach in tiled windows.

## Shipped in 3.36.0

- [x] [A page for each task](../README.md) with its CLI's answer, the files it changed, its terminal and a box to reply, in place of the panel over the board.

## Shipped in 3.35.0

- [x] [Answer a CLI during its turn](../README.md#answer-a-running-cli) with progress reports, scoped questions, manual replies, drafts and opt-in automatic advice.
- [x] [Handle short desktop commands locally](viby-performance.md), keep OCR ready between lookups, use Hyprland’s virtual pointer and begin speech recognition during pauses.

## Next up

- [ ] **Viby across the app, by voice** (founder, 2026-11-18). Shipped in 2.20.0–2.23.0: the call itself, Mute/Unmute, barge-in while speaking or thinking, natural spoken hang-up, immediate safe execution in calls, warm Piper TTS, 0 ms local navigation, two-pass `inspect` (screens, replies, diffs, files, quotas), `after: true` step chaining, core "waiting for you" prompt notes, `key` TUI answers, `shell`, and `workbench` actions. 2.23.0 makes the Vibe tab the call (a pixel V, live words, and tappable chips), adds faster on-device speech models, and lets Viby read and change settings. 3.0.0 lets Viby do anything in the app you can click and makes it the only voice. 3.4.0 adds screenshot pasting, viby.md memory, thread history, multi-round inspect, wave verify loops, 0 ms local reflexes, sentence-streamed Piper TTS, and Copilot/OpenCode reply watching. 3.9.0 keeps Claude Code running between planning turns, makes the next spoken sentence while one plays, matches misheard names, and adds computer use behind Settings → Computer use. Still to do:
  - **Hearing better, the rest.** Talking over Viby has met one desk's speakers (see below): if PipeWire's canceller lets too much through on other setups, the default should become **Never**. Dictation's own start and stop still go by loudness. Silero v6 is published in the same format; v5.1.2 is the one checked.
  - **Speaking up, the rest.** Session-log reply watching covers Claude Code, Codex, Grok Build, Kimi Code, Copilot CLI, and OpenCode, preferring prompt-matched sessions when several run in the same folder. Other CLIs (Cursor Agent, Antigravity, etc.) get a completion word after 20 s of work or via `inspect` reading their screen.
  - **Quicker answers, the rest.** 3.9.0 keeps Claude Code running between turns (for two minutes after the last); Grok Build, Codex and Antigravity CLI still start for each turn.
- [x] **Local AI over Google Colab + Pi harness** (founder, 2026-12-08; full plan in `docs/local-ai-colab-plan.md`). Added **Pi** as a 4th Local AI coding harness (alongside OpenCode, Claude Code and Codex), raised non-loopback `probeLocalServer` timeout with vLLM `max_model_len` parsing, and shipped `docs/colab-local-ai.ipynb`.
- [ ] **Viby as quick on the desktop as OpenAI's live computer use** (founder, 2026-12-18). Steps 1 and 2 shipped in 3.42.0 (looking first, and saying what changed after acting). 3.45.0 adds persistent Wayland virtual pointer pooling, spatial diff boxes, desktop OCR `[#N]` indexing, full-res region `zoom`, `switch-workspace`, `wait-for`, `scroll until=label:`, `wl-copy` auto-paste with clipboard restore, pace/mouse-override/highlight settings, double-<kbd>Esc</kbd> stop pill, local multimodal vision with text-only fallback, Browser Dock/app look-ahead, and one-shot recovery. Next: verify those on a real physical Hyprland desktop, watch windows continuously a few times a second in memory, and give hidden Qt windows (such as OBS) another signal beyond frames.
- [ ] **Muse as a planner**, later (founder, 2026-11-07).
- [ ] **Maybe later:** the desktop voice key (Super+Alt+V) straight to Viby, and a per-workspace strip in Code (the Running list in Viby covers Stop all for now).

## Only checked with stand-ins

- **Viby's reminders and reactions**: a real planner working out a deadline in another time zone and setting the alerts, a reminder's notification and chime on the real desktop, one that comes due while the computer sleeps, and a real planner changing its answers after a few reactions. The scenarios use a stand-in planner and a hidden window.

- **The task page with a real CLI in the app**: the answer, a reply to an open CLI, a continued session and the hold on a permission menu ran with a stand-in. The reader behind the answer was run on real Claude Code logs, outside the app.
- Exercise live CLI advice with signed-in Claude Code and Codex planners, a real Local AI model and a paired phone. The desktop scenario uses a stand-in planner and the real control socket.

- **Workspace sync between two real machines** (2.19.0): on a local network, over Tailscale, and with Omarchy's firewall opened by the command Settings → Sync shows. Everything else about it runs against two real Syncthings on one machine.
- **One phone page for two real computers** (2.21.0): a real phone, over Tailscale, with the desktop and the laptop both shared. Driven so far between two local ports in headless Chrome; a tailnet's names are covered by unit tests only. Settings → Phone's address and QR code were checked against the laptop's real Tailscale (a renamed machine, #98), and the desktop's page was opened over the tailnet at phone size. **Scan its QR code** inside the page has never run: it needs Chrome on Android (the camera and its barcode reader), which no desktop Chrome has. The phone camera opening Settings → Phone's QR code is the same link the tests open, but hasn't been pointed at a real screen.

These work against fake CLIs, synthetic audio and the hidden test window. Nothing is known to be wrong:

- Dictation with a real microphone and Viby's voice on real speakers.
- **A call with Viby**, beyond the founder's first one: whether the pause that ends a turn (0.9 s) feels right over a longer session, whether a real keyboard or the room sets the speech detector off (made-up typing, tones and hiss don't), and Viby speaking up about a real CLI's answer.
- **Phone calls with Viby and answering a CLI from the phone** (3.19.0): driven in headless Chrome with a spoken WAV as its microphone, against the real speech-to-text (Parakeet) and Piper voice. A question was heard, answered aloud and played, and "hang up" ended it. Not yet on a real phone: whether iOS plays Viby through the speaker or the earpiece while the mic is open, the loudness threshold in a real room, and Gemini/Antigravity, Codex and Grok menus beyond the screens in the tests.
- **Talking over Viby on other speakers.** The founder's call (2026-11-18) is the only one on real speakers: Viby stopped cleanly when talked over and didn't cut itself off. Laptop speakers beside their microphone, Bluetooth, a loud room, and whether whisper hears as well through the canceller as without it, are untried. The echo guard (Viby's own words dropped, talking over switched off for the call) has only run in tests.
- The 0.8.0 sounds on real speakers.
- The tray's amber corner and pinning it from the tray's arrow, on the real bar. (The tray and its menu were checked by hand on 2026-09-28.)
- The 2.8.1 Start at login fix across a real login. A real login found the missing icon; the fix was checked against a stand-in tray host.
- Settings → Storage's first upkeep on a large real run folder.
- A task in its own copy on a repository Claude Code hasn't trusted yet.
- **Viby on a physical Hyprland desktop.** Check clicks, scrolling and dragging through the installed app, and a real planner choosing a target from a screenshot. [Isolated checks](viby-performance.md) cover a nested Hyprland session with real capture, virtual clicks and wheel events, GTK shortcuts, typing and submission. The built app exercises clicks and typing in its own window.
- **Local AI against a real model server** (3.12.0): Ollama, `llama.cpp` and LM Studio found, connected and planned with by Viby, OpenCode, Claude Code and Codex each coding on one, and a server on another machine over the home network or Tailscale. Built against stand-in HTTP servers and the real CLIs' flags; `status.md` lists exactly what was checked. 3.15.0's **Run a server** was driven with the real `llama-server` in router mode; Ollama and LM Studio starting from it are still to try.
- **3.16.0 with real CLIs.** A real Claude Code, Codex, Grok Build or Copilot cut off by a quit, a crash or an update and picked back up with **Continue its session**; a real CLI proposing a line with `vibeforge remember`; a routine on a real CLI ending by itself, or stopping on a real question; Antigravity in a routine ending at its time limit. All of these ran against stand-in CLIs that write the same session logs, in the built app or through the service. The update's restart waiting for CLIs to finish their turn has no automated test yet.
- **Putting files back on a large real repository** (3.16.0): how long the start and end snapshots take on a big working tree, and a real `git gc` and `git push` beside the hidden refs. Checked so far with real git on small repositories in tests.
- **3.17.0's notes on the real desktop.** That a finished routine or task, while you're typing in VibeForge, comes as a note in the window and not as a desktop pop-up, and still reaches the desktop once you've switched to another window: it rests on Electron's idea of focus under Hyprland, which the tests can't see.
- **Codex as Viby's planner.** Built to Codex's JSON lines and tested against its real "not signed in" answer. Codex isn't signed in on this machine, so a real plan from it waits for someone who uses Codex.

## Left from recent audits

From the 2026-12-07 audit (everything else in it shipped in 3.25.0):

- [ ] **Release the Android widget** with the 2026-12-20 audit fixes (WebAPK-only links, https only). The code is done; phones get it with the next widget-v release.
- [x] **A run is credited with edits that arrived by Sync** while it ran, and putting its files back would take them too (resolved via `sync/desk.ts` peer-sync tracking & snapshot attribution guards).
- [x] **Some tests still read the developer's own folders** through defaults: `~/Projects` (Viby's lookup), `~/AI` and `~/.lmstudio` (the Local AI card), `~/.codex/config.toml` (gated on `VIBEFORGE_HOME` / `HOME` isolation).
- [x] **Pooled tokens**: days merge by each machine's own local date (`UsageSyncFile.zone` added), and the "waiting" note now shows alongside already-pooled peers.

## Parked

- [ ] **A buzz when the phone is locked.** The page already buzzes while it is open. A locked phone needs Web Push, which goes through Apple's or Google's push servers: the first third-party service VibeForge would use. Parked on 2026-10-20; if it comes back, it is opt-in and the push carries no content.

- [ ] **An AUR package**, so Omarchy users can update with `yay`. Parked because the AUR has closed new account registration for now (2026-09-25); watch aur-general or the Arch news feed for it to reopen. `packaging/aur/PKGBUILD` (`vibeforge-bin`, `x86_64` and `aarch64`, installing without `.vibeforge-installer` so VibeForge leaves updates to the package manager) and the `linux-arm64` release build are ready in the repository.

- [ ] **Optional rootless CLI sandboxing (`bubblewrap` / `bwrap`)** (Phase 2 security roadmap, parked 2026-12-02). Optionally wrap coding CLI spawns in a rootless Linux `bwrap` namespace restricting filesystem mounts to the active workspace, CLI config/auth folders, and system binaries — turning Allowed Folders and Protected Paths from policy-level guardrails into kernel-enforced isolation without requiring root or Docker.

## Known rough edges

- **No tokens from Cursor Agent or Crush** (looked at 2026-10-26, see `archive/status-log.md`). Cursor Agent only gets its counts from Cursor's server and hands them to hooks; Crush overwrites each session's count with the latest context size. Revisit if either starts keeping a per-call log.
