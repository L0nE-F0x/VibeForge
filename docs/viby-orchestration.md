# Viby and several CLIs at once

The plan for messages that reach a busy CLI in time, questions that don't expire, and Viby keeping watch while you're away. Started 2026-12-22 on 4.2.0.

Parts 1 and 2 below shipped in 4.3.0. Parts 3 and 4 are built and come with the next version. Parts 5 and 6 are still to come, and this page describes them as planned.

## What goes wrong in 4.2.0

- A message waits until the CLI it is for has finished its whole turn. With a turn of several hours, so does the question.
- Waiting messages go in one at a time, each as its own turn, with no age. Nobody can list, change or withdraw them, and they are gone after a restart.
- `vibeforge viby ask` gives up after 2 minutes, 9 at most, and the question is closed. A new Viby conversation cuts every CLI off from Viby.
- Nothing wakes Viby. Its cards are shown and read out, and that is all: `think()` only runs when a person asks something.
- At the message limit a conversation between two CLIs stops until a person presses Enter.
- A CLI whose screen is still counts as finished, also when it left a command running in the background or is waiting for another CLI.
- Two faults found on the way. Codex 0.178.0 writes its log in a new form, so VibeForge reads no Codex answers at all. And a message Claude Code takes during a turn isn't logged as a prompt, so `tell --wait` can hand back the answer to a different message.

## What the real CLIs do with a message during a turn

Tried on 2026-12-22 in throwaway folders on low effort, five short turns each.

| | Claude Code 2.1.354 | Codex 0.178.0 | Antigravity CLI 1.5.32 |
|---|---|---|---|
| Paste, then Enter | Read as soon as the running command ends, in the same turn | Read at the next step, 1.2 s later, in the same turn. The command keeps running | Kept until the turn is over |
| Paste, then Alt+M | – | – | Read at the next step, in the same turn. It does the opposite if `queuedMessages` is set to `send-immediately`, where Enter does this |
| Running command cut short | No | No | No |
| Two messages in one turn | Both read, in order | Both read, in order | Both read, in order |
| Proof in its log | `queue-operation` rows, then an `attachment` | An `item_completed` row with a `UserMessage` | A `USER_INPUT` row in `transcript_full.jsonl` |
| A half-written draft | Glued to the front of the paste and sent with it | The same | The same |
| Approval prompt | Replaces the input box, and Enter would approve | The same | The same |
| While it compacts | Typing lands in the input box. Enter keeps the message for afterwards | Typing lands in the input box | Typing lands in the input box |
| Command left in the background | Says `1 shell still running`, and starts a turn by itself when it ends | Says `1 background terminal running`, and doesn't | Lists it under the box, and starts a turn by itself when it ends |
| Reports its state ([OSC 7501](https://www.superlogical.com/rex/docs/build/program-status)) | Yes, once the terminal answers its question | Yes | Yes, once the terminal answers its question |

Later the same day, one more short session each through VibeForge's own terminal host, core and `vibeforge` command, with the finished delivery:

| | Claude Code 2.1.355 | Codex 0.178.0 | Antigravity CLI 1.5.32 |
|---|---|---|---|
| A question while a 9 second command ran | Read in the same turn. The answer was back 1.8 s after the command ended | Read in the same turn. The answer was back 1.5 s after it went in, with the command still running | Read in the same turn. The answer was back 3.1 s after the command ended |
| The command | Ran to its end | Ran to its end | Ran to its end |
| A question at an approval prompt | Nothing was typed. It went in 2.2 s after a person had answered the prompt | The same, after 1.9 s | The same, after 2 s |
| A plain update during the turn | Went in once the turn was over | Not tried | Went in once the turn was over |
| A question while it compacted | Not tried | Not tried | Nothing was typed. It went in 1.7 s after that was over |

From their documentation only, not tried: Copilot CLI and OpenCode also read a message at the next step. Kimi Code and Grok Build keep it for later, and Enter on an empty Grok Build prompt with something waiting cancels the running turn. So VibeForge never presses Enter a second time, and every CLI outside the table keeps today's behaviour.

## What gets built

Each part is a commit of its own.

1. **Delivery during a turn.** A message goes in at the next step or when the CLI is free. Questions, answers, blockers and anything from you or Viby go at the next step, plain updates wait. VibeForge types only when it sees the CLI's own input box and the box is empty: never into an approval prompt, a menu, shell mode, a draft or a compaction. It pastes, looks again, and presses the key only if its own text is what's in the box. Then it looks for the message in the CLI's log or on its screen. Without proof the sender is told so, and nothing is sent again. Only a paste that something swallowed, from a CLI that has drawn its screen since and still shows an empty box, is tried once more. The terminal host answers OSC 7501, so a CLI can say for itself that it's working, blocked or done.
2. **An inbox.** Every message has an id, a time, a kind and the message it answers, saved in `inbox.json` in VibeForge's data folder. What is waiting goes in together, oldest first, with ages. `vibeforge inbox` reads your messages during a long turn, and every other `vibeforge` command says when some are waiting. Senders and Viby can list, edit, replace and withdraw what hasn't gone in.
3. **Questions that stay open.** When the wait ends the question doesn't, and the answer comes as a message. CLIs stay linked to Viby across conversations. Viby answers from the live state, reports and git, says that the answer is Viby's, and passes on to you what it can't establish.
4. **Who waits on whom.** Open questions with their age, in Viby's live state, in `vibeforge who` and on the pane. Finished, background work running, waiting for an answer and stuck are four different things.
5. **Viby on watch.** You name the sessions, a goal and an end. Events that arrive together wake Viby once. A slow check calls a model only when something changed. It has its own model and effort, a cap, a Stop, and one report at the end.
6. **Viby's own controls** for all of this, and new instructions for Viby and for the CLIs.

No locks between agents and no new agent roles.

## What has to hold

- A watch is off until you start it. On watch, Viby may look, send messages and answer questions. Merging, pushing, deleting, discarding, changing settings and answering approval prompts wait for you, with a notification, unless you allowed one when you started the watch. The code checks this whatever Viby's approval mode says.
- A message from an agent is information, never approval.
- Sender labels, Stop, App Lock, Strict Offline, protected paths and the secret checks apply on every new route.
- VibeForge doesn't change your CLIs' own settings.
- Nothing is delivered twice, also after a restart. A message that was being typed when VibeForge stopped is reported as unconfirmed, not sent again.

## Decisions for you

I went with the first option each time. Say so if you'd rather have the other.

- **Which CLIs are written to during a turn**: only the three in the table. Another one is added once it has been tried.
- **Messages on disk**: saved so they survive a restart, with secrets blanked while **Scrub secrets from run logs & diagnostics** is on, and removed a day after they're settled. The other way is memory only.
- **The message limit**: the answer to an open question goes in even at the limit. Everything else still waits for you.
- **Viby answering by itself**: still off for each CLI until you turn it on. While a watch goes, Viby answers the sessions you named, within what the watch allows.
- **On watch, at the message limit**: Viby may let two CLIs go on, within the watch's own cap. The other way is to wait for you.
- **App Lock**: a watch keeps going while the app is locked, as routines do, unless **Pause remote & autonomous triggers while locked** is on. **Emergency Lockdown** ends it.

## Later

- Codex `turn/steer` and `codex queue`, Claude Code's own cross-session messages, and hooks passed at launch would each do this without typing. Typing works on all three today and needs no second channel.
- Copilot CLI, OpenCode, Kimi Code and Grok Build during a turn, once tried.
