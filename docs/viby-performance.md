# Viby request path review

## Omarchy measurements on 2026-12-16

These timings compare two ways of recognizing text in the same Viby driver. The baseline starts the Tesseract command for each new plan. The other path keeps the language model loaded in a local helper. Each request used a new driver session so a previous plan’s recognized text could never answer the next request.

| Work after the first request | Tesseract command | Warm helper |
| --- | ---: | ---: |
| Focus a GTK window, capture it, locate Publish and move the pointer in nested Hyprland | 95.5 ms | 31 ms |
| Select all, type a new value, click Publish and verify the GTK app received it | 148.5 ms | 83 ms |
| Locate a moving label on an 820×520 test panel with simulated capture and input | 88 ms | 16 ms |

The first row is the median of 14 repeats per mode across two alternating batches of eight requests per mode. The first request of each batch took 101 and 101 ms with the command, 74 and 76 ms with the helper. The isolated session used Hyprland 0.57.2 nested under headless Sway, a 1320×698 GTK window, `grim`, Tesseract 5.5.5 and Hyprland’s socket. A compatibility shim limited the nested client to Sway’s advertised xdg-shell version. The pointer landed inside the target on every run. A separate request selected all, typed “April 2026” and pressed Enter. The GTK field submitted the expected text on four consecutive runs. The first row ends at pointer movement.

For the second row, Viby ran `press Control A then type "April 2026" then click Publish in the Atlas Notes window` against a local test form. Each request changed the year. Timing began at the local command handler and ended when the submitted text matched. All 32 submissions matched. There were four batches of eight requests, in command, helper, helper, command order. First requests took 178 and 174 ms with the command and 141 and 145 ms with the helper. The table reports medians for the remaining 14 requests per mode. The same Wayland virtual pointer, keyboard and permissions were used in both modes. These are measurements on one machine, without an external planner or a physical mouse.

The panel row is the median of 15 repeats per mode after a first lookup of 88 and 89 ms respectively. Both modes selected the same coordinates on all 16 frames, with the target alternating between two positions. To repeat this test on Omarchy with Python 3, Tesseract 5, English data, ImageMagick and DejaVu Sans installed, run the following command. It uses generated images and never reads the desktop.

```sh
VIBY_OCR_BENCH=1 npm test -- tests/unit/viby-targeting.test.ts -t 'compares cold and warm' --silent=false
```

On calls, an idle local recognizer can start work after 320 ms of deep quiet during a short utterance. In detector tests this gave it a 128–384 ms head start. This measures when work can begin. The actual time saved depends on the microphone, speech pattern and model. Viby still waits for the original end-of-speech signal and uses a tentative transcript only for the exact final audio in the same conversation.

## CLI progress reports on Omarchy, 2026-12-16

In three launches of the built app with fresh scratch profiles, a stand-in planner started a Bash test runner through Viby. Each terminal sent eight reports to its own running window. The median for the first report was **82.7 ms** across three launches. The remaining 21 reports had a median of **36.3 ms** and ranged from 33.1 to 42.8 ms. The coverage suite was running in parallel.

The interval starts just before invoking the launcher and ends when the command returns after VibeForge accepts the report. It includes starting the command, authenticating the terminal, saving the message and receiving the socket response. The test also checked that the last report appeared in Viby. Rendering and any later model reply fall outside this timing.

To repeat, use the isolated app and test runner from `e2e/viby-crew.e2e.ts`. Replace its shell script with the loop below, wait for eight lines in the scratch home’s `bench` file and the eighth message in Viby, and subtract the two timestamps on each line to get seconds.

```bash
for n in {1..8}
do
  before=$EPOCHREALTIME
  vibeforge viby status "Test group $n passed." || exit 1
  echo "$before $EPOCHREALTIME" >> "$HOME/bench"
done
```

## Desktop targeting and request latency on 2026-12-15

The starting snapshot included the uncommitted Viby changes on top of `688f8c9`, including the PPM pipeline, indexed controls, context cache and local command handling. The table compares that snapshot with the next optimization pass on the same machine. Each cell is the median of three runs with Node 26.14.0 and Tesseract 5.5.5. The run order was before/after, after/before, before/after.

| Work measured | Before (ms) | After (ms) |
| --- | ---: | ---: |
| First lookup on an 820×520 dark panel | 95.74 | 90.74 |
| Second lookup on identical pixels, different label | 96.05 | 0.86 |
| Grayscale, inversion and 2× interpolation alone | 3.81 | 1.77 |
| Find one control in a synthetic 200-word OCR line | 63.15 | 0.093 |
| 12 label queries among 120 elements | 0.648 | 0.153 |
| 7 window queries among 32 clients | 2.366 | 0.234 |
| 7 fuzzy queries against workspace and CLI names | 5.670 | 0.548 |
| 42 local commands and counterexamples | 0.823 | 0.334 |
| Cold context for 24 folders outside Git | 36.16 | 2.52 |
| Start Codex in project-3 with a stand-in terminal | 4.07 | 2.58 |
| How should we split this work? | 1.68 | 1.50 |
| List my workspaces | 0.71 | 0.52 |
| What's running? | 0.70 | 0.50 |
| Open tasks | 0.80 | 0.61 |
| Add a task | 1.56 | 1.57 |
| Refresh 49 archived threads | 0.29 | 0.27 |
| JSON repair corpus | 0.153 | 0.162 |
| White-panel positioned OCR | 119 | 121 |
| Dark-panel preprocessed OCR | 114 | 110 |

The two lookup rows use real Tesseract with simulated Hyprland capture, focus and pointer operations. Each run uses seven new sessions with two lookups each. Viby takes all 14 captures and starts Tesseract seven times. A session remembers one successful recognition result keyed by the full image digest, executable and locale. It rechecks window geometry and focus even on a hit. Changed pixels, including a blinking cursor, can cost another full recognition pass. The toolbar row stresses a long sequence of adjacent controls. Typical screens have shorter lines. These measurements exclude physical input, live model inference and terminal startup.

All 12 label and 7 window checks passed. The separate dark panel yielded 11 of 11 targets after preprocessing. The command corpus recognized 29 of 29 positives with zero hits on 13 negatives. JSON repair still recovered eight examples and rejected two truncated plans. The synthetic speech endpoints stayed at 448 ms for “go” and 480 ms for “stop”. The small timing differences for task creation, JSON repair and single OCR passes overlap across runs.

Cold inventory shares filesystem checks for common ancestors and concurrent requests. An ordinary Git workspace, worktree, submodule or nested project still goes through Git for verification. A launch checks again for repository metadata before collecting an undo snapshot. An inconclusive check falls back to Git. The 15-second inventory cache can still delay discovery of a new repository initialized in a parent directory.

Run the following command with ImageMagick, DejaVu Sans and English Tesseract data available. For a paired comparison, use the same benchmark files on both snapshots. The filter selects the measurements that work against both implementations. Run the full unit suite separately for the new correctness checks.

```sh
VIBY_BENCH=1 VIBY_OCR_BENCH=1 npm test -- --reporter=verbose --no-file-parallelism \
  tests/unit/viby-benchmark.test.ts tests/unit/viby-targeting.test.ts \
  -t 'benchmarks|measures|refreshes a busy conversation|compares plain OCR'
```

## Earlier request path review

The baseline was VibeForge 3.28.0 at `3760600`. The review ran in the separate `vibeforge/improve-viby` worktree. All measurements use synthetic workspaces and conversations.

### Measurements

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
| Workspace 4, press F8 | Switches to workspace 4, checks the switch and presses F8 in the window in front. The reply names the window. A plain *“go to workspace four”* also works, unless a VibeForge workspace has that number in its name. |
| Press numpad 1 | Presses the keypad's 1 (also *“press 1 on my numpad”*). Only F-keys and keypad keys run at once without a window name. Other keys wait for the planner. |
| Use numpad 1 to switch the OBS scene, but keep the game in front | Viby takes a picture of OBS on its own workspace and sends it to the planner with the request and the open windows. The planner names OBS by its class in its first answer, and Hyprland presses the key in OBS without switching to it. OBS doesn't draw on a hidden workspace, so the result says Viby can't tell from the screen whether it worked. |
| Workspace 4, press F8 | After the key, Viby says whether the game in front changed: *“Pressed F8 in Mistrunner Jam Edition. Something in it changed on screen.”* A game in motion gets *“It keeps changing on its own…”* instead. |
| Click “Save draft” in the Notes window | Focuses the named window, finds one matching text label in a fresh capture, checks focus again and clicks its center. |
| Scroll down 4 in the Notes window | Positions the wheel over that window and scrolls without capturing it. |
| Press Control L in the Notes window | Checks the selected window before keyboard input. |
| Type "April.md" in the Notes window | Types the quoted text. Quotes distinguish literal text from a description of what to write. |
| Click Choose entry near Row Beta in VibeForge | Checks visible controls and looks for one matching anchor, including plain text in a table. |
| Type "April" into the second Search in the Browser Dock and submit | Selects the second matching control in reading order, types the quoted text and presses Enter. |
| Press Control F then type "April" in the Notes window | Focuses Notes once, presses Ctrl+F and types the search term without a screenshot or planner. |
| Click Show filter then type "April" into Filter rows then click Use filter in VibeForge | Finds each control as the previous action changes the view. The control names are examples. |
| Click Tasks in VibeForge | Resolves the visible control in the current app view and sends native Electron input. |
| Click Home in the Browser Dock | Checks the current browser tab for an enabled control with that label. |

To combine actions locally, use two to four English commands separated by `then`. Name a single destination at the end. Use clicks, scrolling, key presses or quoted text. Put `and press Enter` at the end to submit a final typing step. Use an open window in which the requested shortcut works. The local route skips the planner for these commands on Hyprland and X11, and inside VibeForge and the Browser Dock. Unquoted dictation, Alt or Super shortcuts in a sequence, conditionals and requests spanning multiple windows need planning.

With **Ask for everything**, review the steps on one card, then choose **Go**. Viby checks permissions before starting and again at each input. A later failure stops the remaining steps. Earlier inputs stay in effect.

![Viby waits for Go before focusing Notes, pressing Control F and typing April.](../site/assets/viby-sequence.webp)

Named clicks require both **See** and **Click and scroll** for the target surface. A named desktop window also requires pointer access to focus it. Keys and typing use **Type and press keys**. A key aimed at a named window also needs **Click and scroll**, because outside Lua-based Hyprland Viby focuses that window first. No tools are installed automatically. Local actions use the existing permissions, approval policy, protected paths and lock checks.

On Hyprland, Viby uses the window's current or initial title and class, including Chromium web app names. When a name fits several windows, an exact name wins, then a whole word of a window's current title or class, then part of a word, then a name the window only had when it opened. When a request is about the desktop and **See** is allowed there, Viby includes up to 12 open windows with it: title, class, workspace and address. Window titles go through secret scrubbing first. Viby also looks at one window before the planner answers: the one whose name comes first in the request, or the window in front when none is named, unless that is VibeForge. When a name fits several windows, the focused one wins, then the one whose title starts with that word (OBS Studio's “OBS 33.0.3 …” over a tool called “ApexForge OBS”). Otherwise Viby doesn't look and the planner picks from the list. A window on another workspace is captured with `grim -T` and the window's stable ID, without switching to it. The details say it isn't on screen, and a click from that picture stops until the window is in front. Claude Code and Codex get the picture. Grok Build, Antigravity and Local AI get the text Tesseract read in it. The window's name and that text go through secret scrubbing. The picture goes as captured, as it does when the planner asks to look. Viby waits at most 0.5 s for the window list and 2.5 s for the picture, and asks without them when the desktop is slower. The look counts as reading the screen: a key or text the person didn't say waits for **Go**.

After a key, click or typing on Hyprland, where **See** is allowed on the desktop, Viby checks the window it acted in. It takes two pictures of that window 40 ms apart just before acting (`grim -T <stableId> -t ppm -`, piped to VibeForge and kept in memory). Then it takes more 50, 120, 250 and 450 ms after acting, stopping at the first change. A change means more than 64 pixels differ by more than a little in colour: a 12×12 icon counts, a blinking text caret doesn't. The step's result, and Viby's reply to a plain request, end with one of these sentences:

- *Something in it changed on screen.* Viby says that it changed, not what changed.
- *Nothing in it changed on screen within half a second.* Said only for a window on screen.
- *It isn't on screen, so I can't tell from the screen whether that worked.* For a window on another workspace that showed no change. On Hyprland 0.57 on 2026-12-18, a Qt window (a QML counter, standing in for OBS) on a hidden workspace kept its old picture while its counter ran. A Chromium window there kept drawing, so a change it shows still counts.
- *It keeps changing on its own, so I can't tell from the screen whether that worked.* The two pictures before acting already differed, as in a game in motion or a video.

The planner is told that nothing changing may mean it didn't work: say so and ask, never repeat it unasked. Super shortcuts and media keys act outside the window, so Viby doesn't check them. A sound, or a change in another window, isn't seen. It checks that the intended window gained focus. It requests the correct monitor scale from `grim` and maps screenshot pixels to logical coordinates. A window can move before a planned click. Changes to focus, size, workspace or scale invalidate the scoped coordinates. A plan depending on a live capture cannot reuse that capture after its conversation is reloaded. Repeat the request to check the current view.

For clicks and scrolling Viby first checks that the Wayland display matches the selected Hyprland instance. When the compositor offers the [virtual pointer protocol](https://wayland.app/protocols/wlr-virtual-pointer-unstable-v1), Viby creates a pointer for that action, positions it and checks permission again before sending button or wheel events. If the compositor does not confirm delivery, Viby stops. If the protocol is unavailable before positioning, the existing input helpers can handle the action. Dragging still uses an input helper.

On Omarchy with system Tesseract 5 and Python 3, a helper loads the recognizer while `grim` captures the window. It receives grayscale pixels through a pipe, clears the page after recognition and closes after 15 seconds idle or when VibeForge locks. A busy or unavailable helper falls back to the Tesseract command on the same pixels. Only identical fresh frames within one plan can reuse recognized labels. On Lua-based Hyprland, Viby sends every key except Super shortcuts and media keys through the compositor (`hl.dsp.send_key_state`). It goes to the window named in the step, the window Viby focused, or the window in front. Hyprland looks the key up in the active keyboard layout, so applications read the real keycode. A keypad digit goes by its keycode, because its name depends on Num Lock. If Hyprland doesn't know a key's name, Viby sends the keycode instead. If Hyprland doesn't confirm a key, Viby stops rather than send it again. Without the compositor, keys go through a keyboard device (the Python helper on `/dev/uinput`, or `ydotool`) before `wtype`. `wtype` gives keys made-up keycodes, so games and OBS hotkeys read them as other keys. It types text with a 10 ms pause between keys, because without one the first key was dropped.

For desktop text targets, `tesseract` supplies local word boxes. Viby checks for installed data matching the app language or system locale. Supported packs include German, Spanish, French, Portuguese, Japanese, Simplified Chinese and Indonesian. English is included when available and is the fallback. Viby first looks for the normalized label, then considers toolbar words, decorative symbols and limited OCR errors. It requires a label confidence of at least 75 and rejects phrases containing a word below 55. Ordinals count even weak occurrences, so a low-confidence first button cannot silently promote the second one. A label lookup uses an in-memory PPM when available and removes any temporary PNG on success or failure. Normal screen inspections retain the existing bounded capture history and can be shared with the configured planner. App and Browser Dock label clicks use the current visible controls without a screenshot. They skip OCR typo correction. Before reusing an indexed control, Viby checks the page URL, viewport, label, kind and center again. An incomplete scan cannot establish a unique label. The audit entry excludes typed text, control labels and window titles.

All planners can request a label using a computer click step with `target: "label:Save draft"` and `options: "surface=desktop"`. Screen findings include recognized text positions or visible controls. Grok and Antigravity receive text findings. An explicit image rejection can trigger one text-only retry on the same planner during that request. No desktop steps are repeated for this retry.

### Computer-use measurements

On the founder's desktop on 2026-12-18 (Omarchy, one 2560×1440 monitor at scale 1.25), the planner took a median 5.1 s per turn with Claude Code on Opus over 280 turns when its session was already running, and 8.9 s over 61 turns when it had to start. A request that needed a look took two of those turns. Capturing a 2530×1380 window took 55–58 ms with `grim -T`, also on another workspace, and shrinking it to 1568 pixels as a JPEG in Electron took 24–26 ms. Reading its text with the Tesseract command took 0.9–1.1 s, so Viby skips that for planners that get the picture. A look before a Claude Code or Codex turn costs about 0.1 s instead of a turn. For the before-and-after check, a window's PPM picture took 10–26 ms (100 ms for one Chrome web app), and comparing two full 2530×1380 pictures took 0.5 ms when they matched and 6.6 ms when they didn't. The check adds about 0.15 s to an action whose window changes at once, and up to about 0.6 s when nothing changes.

In the controlled workflow, a named click took **zero planner calls**. The equivalent focus → inspect → click workflow used two planner turns. Adapter tests used simulated Codex, Claude, Grok, Antigravity and local replies with a simulated Hyprland desktop. The local model rejecting images used one additional planner call. Each workflow captured once and clicked once. The headless Electron test exercised real controls, including duplicate labels and disabled buttons, and opened Tasks.

The optional OCR benchmark alternates five runs per mode against a synthetic 1920×1080 notes panel. On this machine with Tesseract 5.5.5, plain OCR returned “Save draft Publish” as one line in a median 112 ms. Sparse TSV recognition and parsing returned two separate labels and their centers in 111 ms. This difference is too small to claim faster OCR. The benchmark excludes screen capture, a live planner and physical input.

Run `VIBY_OCR_BENCH=1 npm test -- tests/unit/viby-benchmark.test.ts -t 'compares plain OCR' --silent=false` with ImageMagick, DejaVu Sans and English Tesseract data available. The fixture is generated locally and never captures a real display.

## Limits

The new command and speech patterns primarily cover English. Ambiguous requests, longer sequences and model-specific edits still depend on the planner. The fragment buffer is bounded and can miss longer pauses. Repository state outside VibeForge can change between observations. A Hyprland region capture shows the visible pixels in that rectangle. An overlapping window or a cursor drawn over a label can prevent a match. Move it away and retry. X11 uses window-relative coordinates for clicks, targeted typing and scrolling from a scoped screenshot. A named click uses its own temporary window-only capture. Live microphones, speech synthesis, logged-in model providers and physical desktop input were not exercised. Use the call, computer-use, Viby workflow and orchestration tests for controlled examples.

For X11 named clicks, Viby uses `xdotool` and ImageMagick’s `import` on the active client window. A private Xvfb display with Openbox, a German test button and German and English Tesseract data registered a single click through the service. The automated Hyprland suite simulates compositor responses. The separate nested desktop measurements above use a real compositor. OCR can miss duplicates or find static text that looks like a button. App and Browser Dock matching can also inspect open shadow roots and same-origin frames. Cross-origin frames, closed shadow roots and some custom widgets remain out of reach. A successful input result confirms delivery to the input driver. Verifying an application outcome such as a saved document still requires observing that outcome.
