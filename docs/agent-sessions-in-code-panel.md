# Design: Agent Sessions in the Code Panel

**Status:** Implemented in VibeForge 4.2.0 (Option A chosen by creator, enhanced with Runs live jump + both empty-state launchers + legacy trailing Chats tab)  
**Baseline:** VibeForge 4.2.0 (`docs/agent-sessions-in-code-panel.md`)

## 1. Context & Ground Truth (VibeForge 4.0.0)

VibeForge does not have two ways to start a coding CLI — it actually has **three**:

1. **Agents panel → Chats tab** (`ChatDesk.startChatRun` → `origin: "agent-chat"`): opens a standalone terminal inside `SessionPane`, injects the agent's brief, skills, memory, and allowed folders, and attaches `agentId` + `chatId`. It is **outside any workspace** (`workspaceId: null`) and locked to the agent's first existing allowed folder (`places[0]`).
2. **Code panel (manual)** (`WorkspaceDesk.startEngine` / `startShell` → `origin: "code"`): opens real workspace terminal panes with splits, tiling, side-by-side workspaces, Files & Browser dock, Agent Talk controls (`TalkButton`, `TalkChip`), ZERG MODE, and cut-off recovery — but has **no UI to launch a saved agent**.
3. **Viby `start` with an `agent`** (`OrchestratorDesk` → `WorkspaceDesk.startEngine` with `agentId`, `copyOf`, `orchestrated: true`, `swarm`, `model`, `effort`, `cliMode`, `agyOrchestrator`): **already launches saved agents directly inside Code panes.** It reuses most of what you want, which gives us a big head start — though it currently has 6 concrete bugs/gaps because Code panes themselves do not yet know about `agentId`.

Under the hood, all three paths already share `ServiceCore.launch` and `electron/pty-host.cjs`: PTY registration (`VIBEFORGE_PTY`, `VIBEFORGE_PTY_TOKEN`), run records, git start/end snapshots, diffs, transcripts, `vibeforge remember`, and the backend `SwarmWatch` and `MessageDesk` (`isCodingCli`).

---

## 2. Feature-by-Feature, Panel-by-Panel Gap Table

| Feature | Agents panel (Chats tab) | Code panel (Manual) | Code panel (Viby `start` + `agent`) |
| --- | --- | --- | --- |
| **PTY host registration** (`VIBEFORGE_PTY`, token, mirror, scrollback, crash recovery) | **Yes** | **Yes** | **Yes** |
| **Run records & snapshots** (transcript, diff, search, Put files back) | **Yes** (`workspaceId: null`; always enters Review inbox) | **Yes** (`workspaceId` + `paneId`; enters Review inbox only if files changed) | **Yes** (`agentId` + `workspaceId` set) |
| **Agent brief, skills, memory & allowed folders** (`vibeforge remember`) | **Yes** (always injected on first message) | **No** (bare CLIs only) | **Yes** (minor gap: empty prompt leaves `# This run` blank instead of `"Read this, then wait for my first instruction."`) |
| **ZERG MODE** (sub-agent panels) | **Partial** (`SwarmWatch`, `<SwarmChip>`, and `<SwarmStage>` *are* already rendered in `SessionPane`, so manually started sub-agents appear — but there is no UI to launch with `swarm: true` and single-pane space is tight) | **Yes** (full pane stage; no manual swarm toggle yet) | **Yes** (full ZERG MODE + `swarm: true` launch via `/swarm` or Claude `ultracode`) |
| **Agent-to-agent talk** (`who`, `tell`, `task`, Send to…, Review with…, Lead) | **Partial backend, no UI** (CLI gets `TEAM_COMMANDS` and is reachable by handle, but `SessionPane` has no `TalkButton` or `TalkChip` — no Send to…, Review with…, message counter, held-task Start chip, or Stop. `workspaceId: null` breaks workspace-scoped `who` and cross-workspace intro checks. `allowVibeforge` is not passed, so Claude asks permission on every `vibeforge` call) | **Yes** (`TalkButton`, `TalkChip`, `leadNote`, `allowVibeforge`, workspace scoping) | **Mostly yes** (gets Code's `TalkButton`/`TalkChip` + `workspaceId`, **but** two bugs: `allowVibeforge` is silently dropped in `core.ts:903` because `instructions` is `null`, and `leadNote` is skipped when the agent runs on the lead engine) |
| **Tiling, splits, side-by-side workspaces, drag-drop, maximize, Files & Browser dock** | **No** | **Yes** | **Yes** |
| **Pre-launch options** (model, effort, `cliMode`, Antigravity Orchestrator, engine override, swarm) | **None in UI** (only saved engine + Antigravity Orchestrator on agent Settings; backend `chats.create` accepts them for Viby) | **Partial** (Antigravity Orchestrator picker on empty state and fresh-shell hint only) | **Yes** (`engine` override, `model`, `effort`, `cliMode`, `agyOrchestrator`, `swarm`) |
| **Review copies** (git worktrees + Apply / Discard) | **No** (always in-place) | **Partial** (Open branch + Copy setup exist; CLI starts run in-place) | **Yes** (`branch` creates a worktree copy, runs `copySetup`, tells agent to work in the copy, supports Apply / Discard) |
| **Live Viby control** (`tell`, `key`, `read`, `stop`, `viby status`/`ask`, `show`) | **Partial / clunky** (Viby sees live `agent-chat` sessions and can `tell`/`key`/`read`/`stop`, but `followTo` navigates to Code instead of Agents, workspace name is missing, and `CrewChannel` is not linked on manual start) | **Yes** (focuses exact pane) | **Yes** (full, including `CrewChannel` on start and `verify` auto-fix loops) |
| **Pane identity, Restart / Continue & cut-off recovery** | Chat-level Continue inside Agents | Pane-level exact `--resume` saved in `layouts/<ws>.json` | **Bug today:** `PaneLaunch` has no `agentId`, so `useWorkspacePanes` (`engineOfTitle`) mislabels the pane as the default CLI instead of the agent's name, and Restart/Continue loses the agent's brief, skills, and memory |
| **Multi-folder agents** | **No** (stuck on `places[0]`) | Runs in the selected workspace | Runs in the chosen workspace (checked against `agent.places`) |
| **Phone Companion** | Launching an agent from Phone calls `chats.launchAgent` (creates an `agent-chat` outside Code, not a Code pane) | Launching a CLI calls `workspaces.startEngine` | Shown under workspace with full controls |

---

## 3. What Viby's `start` + `agent` Already Proves

Viby's `start` handler (`src/core/service/orchestrator.ts:3933-3986`) calls `WorkspaceDesk.startEngine` (`src/core/service/workspaces.ts:382-481`), which already wires up brief/skills/memory injection, `copyOf` worktree messaging, `workspaceId`, `agentId`, `orchestrated: true`, model/effort/`cliMode`/Antigravity Orchestrator, and `swarm`.

Because that path already exists, the cleanest fix builds straight on top of it and repairs six real bugs/gaps in the shared path:

1. **Carry `agentId` (and optional launch config) in `PaneLaunch`** (`src/core/types.ts`, `isLayoutNode` in `src/core/store/config.ts`, `useWorkspacePanes.ts`, and `PaneView.tsx`) so Code panes display the agent's name/avatar and preserve the agent across Restart, Continue, and cut-off recovery.
2. **Enforce `cwdAllowed(workspace.path, agent.places)` inside `WorkspaceDesk.startEngine`** itself, rather than only in `orchestrator.ts`, so no caller (manual UI, Phone, or future tools) can bypass folder permissions.
3. **Fix `allowVibeforge` for agent launches** (`src/core/service/core.ts:903` and `src/core/engines.ts:298`): currently `instructionArgs` is only called when `instructions` is non-null, so Claude Code's `--allowedTools` for `vibeforge` commands is dropped when `agent` is set (`instructions: null`). Optionally include `leadNote` when the agent runs on the configured lead engine.
4. **Use the same empty-prompt fallback as Chats** (`"Read this, then wait for my first instruction."`, matching `src/core/service/chats.ts:333`) so starting a saved agent without typing an opening prompt never leaves `# This run` blank.
5. **Expose full pre-launch options** (`model`, `effort`, `cliMode`, `swarm`, `copyOf`) through `TeamService.startEngine` and the `code.engine` IPC method.
6. **Route Phone Companion's agent launch** (`electron/companion.ts:242`) through `startEngine` instead of `chats.launchAgent`, so phone-started agents appear in Code with every workspace feature.

---

## 4. Three Concrete Design Options

### Option A — Unified Session Model: Saved Agents as Launch Profiles in Code *(Recommended)*

**Mental model:**
- **Agents** defines *who* an agent is (brief, skills, memory, allowed folders, settings, run history).
- **Code** is *where* every project terminal runs — shells, bare CLIs, and saved agents side by side.
- Both panels are two doors into the **same** Code pane session.

**How it feels (UX):**
- **In Code:**
  - Empty workspace state keeps the existing CLI buttons and adds a **"Start with agent…"** picker showing agents allowed in this workspace (plus a clear action to allow another agent here if wanted). Right-clicking any CLI button opens **"Start with agent…"** to run a saved agent on that specific CLI (engine override).
  - Workspace list right-click / `⋯` menu, toolbar split menu, and fresh-shell hint bar gain **"Start agent…"**.
  - An optional compact pre-launch popover lets you pick **In place vs. New review copy**, **Engine override**, **Model / Effort / Mode / Antigravity Orchestrator**, and **Swarm**.
  - Pane headers show the agent's avatar and name (plus an engine chip when overridden or helpful), along with the full `TalkButton`, `TalkChip`, `SwarmChip`, recording link, and agent-aware Continue/Restart.
- **In Agents (two sub-options to choose from):**
  - **A1 *(Recommended)*:** Rename the **Chats** tab to **Sessions**. It shows the agent's live Code panes and recent sessions (clicking a live one jumps straight to its Code pane), plus a quick **"Open in Code"** launcher with an optional opening message, a workspace picker when the agent has multiple allowed folders, and **In place / New copy**. Past `agent-chat` transcripts stay readable and continuable — continuing opens them in Code.
  - **A2:** Keep **Agents** strictly for configuration and run history, with a single primary **"Open in Code"** button in the agent's header (no chat composer inside Agents).

**How it works (Architecture):**
- Extend `PaneLaunch` and harden `WorkspaceDesk.startEngine` (Section 3) as the single launcher for all workspace sessions.
- Unify desktop manual launches, Viby `start`, and Phone Companion onto `startEngine`.
- The Agents panel lists live sessions filtered by `agentId` instead of owning a separate terminal component for new work.

**Risks & trade-offs:**
- Minor muscle-memory shift for anyone used to typing directly inside Agents → Chats (softened by **A1**, which keeps a quick-start box there).
- Saved layouts referencing a deleted agent must fall back cleanly to the plain engine without breaking the pane.

**Effort:** **Medium** — one cohesive PR; roughly 80% of the backend plumbing already exists.

---

### Option B — Two-Door Launch + "Move to Code" Button

**Mental model:** Keep Agents → Chats as its own separate terminal view, add **"Start with agent…"** in Code, and add a **"Move to Code"** button on live Agent chats to re-home a running PTY into a Code pane.

**How it feels (UX):**
- You can still chat inside Agents as today and click **"Move to Code"** once you want tiling, Agent Talk UI, or review tools.

**How it works (Architecture):**
- Requires everything on the Code side of Option A **plus** live PTY re-parenting: mutating `LiveSession` ownership (`origin`, `workspaceId`, `paneId`), updating `ChatRecord`, and guaranteeing a live PTY is never mounted in two `<LiveTerminal>` components at the same time (which would fight over cols/rows and WebGL contexts).

**Risks & trade-offs:**
- **High structural complexity and split-brain ownership.** Ambiguous rules for closing a Code pane vs. stopping a chat, resuming after a quit/restart, and avoiding terminal mount collisions.
- Agent chats that are *not* moved still lack Agent Talk UI, tiling, review copies, and launch options.

**Effort:** **Medium-High** — more code and double the test surface for a less unified result.

---

### Option C — Upgrade Agents Panel (`SessionPane`) to Feature Parity with Code

**Mental model:** Keep Agents → Chats as the primary home for saved agents, and port Code's missing features into `SessionPane`.

**How it feels (UX):**
- Inside Agents you gain `TalkButton`, `TalkChip`, a folder picker, pre-launch options, review copies, `workspaceId` linking, and fixed Viby `followTo` routing.

**How it works (Architecture):**
- Duplicates Code's controls and workspace-aware state inside `SessionPane` and `ChatDesk`.

**Risks & trade-offs:**
- **Still cannot tile a saved agent beside other CLIs or shells in the same workspace**, use side-by-side workspaces, or view the Files & Browser dock next to it — unless we duplicate Code's entire split-pane workbench inside Agents.
- Creates a permanent double-maintenance burden whenever any Code feature is added.

**Effort:** **High** — plus ongoing maintenance cost on every future terminal feature.

---

## 5. Clear Recommendation: Option A (with A1)

**Option A (with sub-option A1)** gives VibeForge one honest mental model:

- **One session engine:** every workspace CLI — bare, shell-started, saved agent, Viby-started, or Phone-started — runs in Code with full ZERG MODE, Agent Talk, tiling, review copies, live Viby control, run records, and cut-off recovery.
- **No duplicate workbenches:** fixes the existing Viby-in-Code bugs instead of building a second Code panel inside Agents.
- **Smooth transition:** **A1** keeps a fast launcher and session history right on the agent's page, and old `agent-chat` transcripts stay readable.

### Edge Cases Covered Under Option A

- **Same agent already running elsewhere:** Allowed across different workspaces or review copies. If the same agent is already live in the *same* workspace, show a live indicator with **"Focus running pane"** and **"Start another pane"** instead of hard-failing.
- **Folder permissions (`agent.places`):** Enforced strictly inside `WorkspaceDesk.startEngine`. Code menus list allowed agents first; disallowed agents appear behind *"Other agents (allow here & start)"* with explicit confirmation (never silently added). If an agent is opened from Agents into an allowed folder that is not yet a workspace, add it quietly as a workspace.
- **Model / effort / `cliMode` / Antigravity Orchestrator / engine override / swarm:** Defaults to the agent's saved engine and Antigravity Orchestrator config. The optional pre-launch popover lets you override any of them for that launch, validated strictly with `validateLaunchConfig` (zero silent fallback).
- **In place vs. review copy:** Manual Code launches default to **In place** (matching existing Code terminals), with a one-click **"Start in a new copy"** option reusing VibeForge's git worktree copy + Apply/Discard flow.
- **Remote / Phone Companion:** Phone's "Launch Agent" routes through `startEngine` (`orchestrated: true`) so phone-started agents appear right inside Code on desktop with all features. Read-Only Mode, App Lock, and Streamer Mode continue to apply uniformly.
- **Viby parity:** Viby's `start` step already uses `startEngine`. Fixing `PaneLaunch.agentId` and `allowVibeforge` makes Viby-started agents first-class in Code and visible under Agents → Sessions. Viby's planner prompt should steer saved-agent project work toward `start` (Code) instead of `chat`.
- **Seven-language i18n, tours & docs:** All new labels, menus, empty-state controls, Sessions tab copy, tour highlights, "Which one do I use?", `README.md`, `CHANGELOG.md` (`Unreleased`), and `site/` captures will ship together across all seven languages (`en`, `de`, `es`, `fr`, `ja`, `pt`, `zh`).

---

## 6. Decisions Needed Before Building

1. **Direction:** **Option A *(recommended)***, **Option B**, or **Option C**?
2. **If Option A — Agents panel:** **A1 *(recommended)*** (rename **Chats** → **Sessions** with live/recent list + quick **"Open in Code"** launcher) or **A2** (pure config & history, with a single **"Open in Code"** button in the agent's header)?
3. **Code empty-state layout:** keep it uncluttered with a single **"Start with agent…"** button (plus right-click any CLI button to run a saved agent on that CLI), **or** show allowed agents as direct buttons alongside the CLI buttons?
