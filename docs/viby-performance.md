# Viby request path review

The baseline was VibeForge 3.28.0 at `3760600`. The review ran in the separate `vibeforge/improve-viby` worktree. All measurements use synthetic workspaces and conversations.

## Measurements

The biggest repeatable cost was rebuilding the planner context. Each conversation save or activity change cleared repository detection for every project. Even opening Tasks triggered a Git process per workspace. The other large costs were parsing every archived conversation during UI refreshes and asking a planner to answer straightforward questions about data already in the app.

| Request | Before (ms) | After (ms) | Planner calls per 10, before → after |
| --- | ---: | ---: | ---: |
| Open tasks | 18.30 | 1.26 | 0 → 0 |
| How should we split this work? | 17.82 | 3.33 | 10 → 10 |
| List my workspaces | 17.97 | 1.29 | 10 → 0 |
| What's running? | 18.70 | 0.73 | 10 → 0 |
| Start Codex in project-3 | 19.13 | 6.60 | 10 → 0 |
| Add a task called Update documentation | 18.54 | 2.85 | 10 → 0 |

Across those 60 requests, repository probes fell from 960 to 16 and planner calls from 50 to 10. The remaining conversation requests each used one planner call. In a separate test of the conversation list, 10 refreshes of 49 archived threads with 200 turns each went from 490 transcript reads to 49. Typical refresh time fell from 8.68 to 0.36 ms.

### How to reproduce

Run `VIBY_BENCH=1 npm test -- tests/unit/viby-benchmark.test.ts --reporter=verbose --silent=false` with dependencies installed. For a baseline comparison, use the same benchmark file in a clean checkout of the baseline. Normal test runs assert call and read counts with smaller samples. Timing has no pass threshold.

The table uses the upper median of 10 sequential requests per phrase in one service instance with 16 temporary non-Git folders. It measures the desktop dispatch sequence through completion of the service turn and a view refresh. Git probes and filesystem writes are real. The planner returns an immediate empty plan and terminals are stand-ins. The updated path actually creates tasks and launches the stand-in CLI. The baseline only asks the planner for those requests. These figures measure local overhead and avoided calls. They exclude speech recognition, live models, terminal work, screen capture, network and speech playback. The request mix is deliberately weighted toward common shortcuts.

## Changes by stage

| Stage | Change and reason |
| --- | --- |
| Input | Typed, phone and voice requests share local routing. Speech previews reuse vocabulary for one utterance. The call retains a short unfinished phrase across pauses up to five seconds and one replacement utterance during interrupted planner cleanup. Mute, call and thread boundaries prevent stale input from dispatching. |
| Understanding | The chosen planner and requested worker have separate roles. Explicit CLI or agent selections are checked on the initial plan, repairs and follow-ups. An incompatible terminal or saved agent prompts clarification. A simple CLI correction on one pending launch preserves the prompt, branch, workspace and need for approval. |
| Conversation | Hypotheticals and explicit requests to wait cannot approve or start work. Factual questions can fetch answers. Unexpected actions stay pending. The planner gets interrupted requests separately from approval text, changes to the available CLIs and library, and recent outcomes. Cancelled and failed steps no longer supply focus for follow-ups. |
| Planning | Static navigation and inventory avoid the full planner snapshot. Inventory reads only the requested list. Repository detection keeps its 15-second cache across progress events and resets on workspace changes. Changed files are counted once per affected path per plan. Thread previews are revalidated using file metadata. |
| Execution | New local actions use the existing risk policy and execution checks. Repeated identical observations are deduplicated. A failed focus stops later desktop input. A denied inspection cannot feed a guessed click. Named Hyprland captures retain their target, reuse monitor geometry and recheck window position before clicking. |
| Verification and feedback | Verification joins pending workers and resolves the copy by source workspace. A failed check stays failed if the fixer cannot finish. Results override incorrect success predictions. Call failures surface on the panel and failed actions suppress automatic hangup. Diagnostics include planner calls and timing without adding transcripts, prompts, terminal content or images. |

## Computer use on Omarchy

These requests use the same local route from the Viby panel, calls and the paired phone. Examples assume the relevant grants in Settings → Computer use. An action still waits for Go when the approval mode requires it.

| Try saying or typing | What Viby does |
| --- | --- |
| Which windows are open? | Lists application classes, workspaces and the active window. The detail card includes the titles. |
| Switch to Omarchy workspace three | Asks Hyprland to focus workspace 3 and checks the focused monitor. This supports workspaces 1–10. |
| Click “Save draft” in the Notes window | Focuses the named window, finds one matching text label in a fresh capture, checks focus again and clicks its center. |
| Scroll down 4 in the Notes window | Positions the wheel over that window and scrolls without capturing it. |
| Press Control L in the Notes window | Checks the selected window before keyboard input. |
| Type "April.md" in the Notes window | Types the quoted text. Quotes distinguish literal text from a description of what to write. |
| Click Tasks in VibeForge | Resolves the visible control in the current app view and sends native Electron input. |
| Click Home in the Browser Dock | Checks the current browser tab for an enabled control with that label. |

Named clicks require both **See** and **Click and scroll** for the target surface. A named desktop window also requires pointer access to focus it. Keys and typing use **Type and press keys**. No tools are installed automatically. Local actions use the existing permissions, approval policy, protected paths and lock checks.

On Hyprland, Viby uses the window's current or initial title and class, including Chromium web app names. It checks that the intended window gained focus. It requests the correct monitor scale from `grim` and maps screenshot pixels to logical coordinates. A window can move before a planned click. Changes to focus, size, workspace or scale invalidate the scoped coordinates. A plan depending on a live capture cannot reuse that capture after its conversation is reloaded. Repeat the request to check the current view.

For desktop text targets, `tesseract` supplies local word boxes. Viby checks for installed data matching the app language or system locale. Supported packs include German, Spanish, French, Portuguese, Japanese, Simplified Chinese and Indonesian. English is included when available and is the fallback. A direct click needs one exact label after case and whitespace normalization, with every word scoring at least 75. The temporary image for that lookup is removed on success or failure. Normal screen inspections retain the existing bounded capture history and can be shared with the configured planner. App and Browser Dock label clicks use the current visible controls without a screenshot. The audit entry excludes typed text, control labels and window titles.

All planners can request a label using a computer click step with `target: "label:Save draft"` and `options: "surface=desktop"`. Screen findings include recognized text positions or visible controls. Grok and Antigravity receive text findings. An explicit image rejection can trigger one text-only retry on the same planner during that request. No desktop steps are repeated for this retry.

### Computer-use measurements

In the controlled workflow, a named click took **zero planner calls**. The equivalent focus → inspect → click workflow used two planner turns. Adapter tests used simulated Codex, Claude, Grok, Antigravity and local replies with a simulated Hyprland desktop. The local model rejecting images used one additional planner call. Each workflow captured once and clicked once. The headless Electron test exercised real controls, including duplicate labels and disabled buttons, and opened Tasks.

The optional OCR benchmark alternates five runs per mode against a synthetic 1920×1080 notes panel. On this machine with Tesseract 5.5.5, plain OCR returned “Save draft Publish” as one line in a median 112 ms. Sparse TSV recognition and parsing returned two separate labels and their centers in 111 ms. This difference is too small to claim faster OCR. The benchmark excludes screen capture, a live planner and physical input.

Run `VIBY_OCR_BENCH=1 npm test -- tests/unit/viby-benchmark.test.ts -t 'compares plain OCR' --silent=false` with ImageMagick, DejaVu Sans and English Tesseract data available. The fixture is generated locally and never captures a real display.

## Limits

The new command and speech patterns primarily cover English. Ambiguous, compound and model-specific edits still depend on the planner. The fragment buffer is bounded and can miss longer pauses. Repository state outside VibeForge can change between observations. A Hyprland region capture shows the visible pixels in that rectangle, including any overlapping window. X11 planner screenshots still use whole-desktop coordinates and reject a scoped screenshot request. A named click uses its own temporary window-only capture. Live microphones, speech synthesis, logged-in model providers and physical desktop input were not exercised. Use the call, computer-use, Viby workflow and orchestration tests for controlled examples.

For X11 named clicks, Viby uses `xdotool` and ImageMagick’s `import` on the active client window. A private Xvfb display with Openbox, a German test button and German and English Tesseract data registered a single click through the service. The native Hyprland tests simulate compositor responses. OCR can miss duplicates or find static text that looks like a button. App and Browser Dock matching covers visible controls in the main document, with limited support for custom widgets. A successful input result confirms delivery to the input driver. Verifying an application outcome such as a saved document still requires observing that outcome.
