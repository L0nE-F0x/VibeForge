// Pure helpers shared by the Orchestrator's planner, step validator, and call announcements:
// detecting interactive TUI prompts, translating spoken key answers, checking shell safety,
// parsing workbench actions, and turning raw CLI replies into natural spoken summaries.
// No Node imports here so both the window and the main process can run them.

const APPROVAL_MENU_OPTION = /^(?:[❯›>→▶●◉*•]\s*)?1[.)]\s*(?:yes|allow|approve|trust|proceed|run|confirm|accept|continue)\b/i;
const MENU_APPROVAL_WORDS = /\b(?:allow|approve|don['’]t ask again|do not ask again|this command|run command|this edit|always allow|persist to settings|deny|reject)\b/i;

const APPROVAL_LINE_PATTERNS: RegExp[] = [
  /do you want to (?:proceed|continue|allow|run|make this edit|create|overwrite)[^?\n]*\??/i,
  /^would you like to (?:run|make|proceed|continue|allow|apply)[^?\n]*\??/i,
  /^(?:would you like to |do you want to )?run (?:this |the following )?command[?.!]?$/i,
  /^(?:apply|execute) this (?:change|edit|command|tool)[?.!]?$/i,
  /\ballow [^\n]{1,160}\?/i,
  /[^\n]*\((?:y\/n|yes\/no)\)[^\n]*/i,
  /[^\n]*\[(?:y\/n|Y\/n|y\/N)\][^\n]*/i,
  // Kimi Code 2.10, which asks how much it may do by itself before a swarm.
  /^start a swarm task with approvals on\?$/i,
];

/** Trust questions that say the folder's own settings or files may then run: a plan's yes to one waits for Go. */
const TRUST_NEEDS_GO_PATTERNS: RegExp[] = [
  // Codex 0.177, whose question runs on, and its menu's first row when the question has scrolled out of reach.
  /^trust this folder\? codex can read, edit, and run files here\b.*$/i,
  /^1[.)]\s*trust and continue$/i,
  // Claude Code 2.1.
  /^quick safety check: is this a project you created or one you trust\?.*$/i,
];

const TRUST_LINE_PATTERNS: RegExp[] = [
  /^(?:quick safety check:\s*)?(?:do you trust (?:the files in |the contents of )?this (?:folder|directory|workspace|project)|trust (?:the files in |the contents of )?this (?:folder|directory|workspace|project))[?.!]?$/i,
  ...TRUST_NEEDS_GO_PATTERNS,
];

const LOGIN_LINE_PATTERN = /^(?:session expired\.\s*)?((?:please\s+)?(?:run \/login|sign in|log in)\b[^\n]*)$/i;

function matchPattern(line: string, patterns: readonly RegExp[]): string | null {
  for (const pattern of patterns) {
    const match = pattern.exec(line);
    if (match) return cleanPromptLine(match[0]);
  }
  return null;
}

/**
 * Inspect the bottom of a quiet terminal's screen for an interactive TUI prompt waiting on a
 * person (folder trust, tool approval, y/n confirmation, sign-in). Null when at a normal prompt.
 */
export function detectWaitingPrompt(screen: string): string | null {
  if (!screen.trim()) return null;
  const lines = screen
    .split(/\r?\n/)
    .map((line) => cleanPromptLine(line.replace(/\s+/g, " ").trim()))
    .filter(Boolean)
    .slice(-36);
  if (!lines.length) return null;

  // Check the bottom-most numbered confirmation menu first, inspecting only the lines
  // directly above option 1 so trust words inside an earlier command payload can't mask an approval.
  let yesOption = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (APPROVAL_MENU_OPTION.test(lines[i])) {
      yesOption = i;
      break;
    }
  }
  if (yesOption >= 0) {
    const menuHasApproval = lines.slice(yesOption, yesOption + 12).some((line) => MENU_APPROVAL_WORDS.test(line));
    const above = lines.slice(Math.max(0, yesOption - 4), yesOption);
    for (let i = above.length - 1; i >= 0; i--) {
      const approval = matchPattern(above[i], APPROVAL_LINE_PATTERNS);
      if (approval) return approval;
    }
    if (!menuHasApproval) {
      for (let i = above.length - 1; i >= 0; i--) {
        const trust = matchPattern(above[i], TRUST_LINE_PATTERNS);
        if (trust) return trust;
        if (above[i].endsWith("?") && /\b(?:allow|proceed|permission|confirm)\b/i.test(above[i])) return above[i];
      }
    }
    return lines[yesOption];
  }

  // Without a numbered menu, scan bottom-to-top for approval prompts first, then anchored trust or sign-in.
  for (let i = lines.length - 1; i >= 0; i--) {
    const approval = matchPattern(lines[i], APPROVAL_LINE_PATTERNS);
    if (approval) return approval;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const trust = matchPattern(lines[i], TRUST_LINE_PATTERNS);
    if (trust) return trust;
    const login = LOGIN_LINE_PATTERN.exec(lines[i]);
    if (login) return cleanPromptLine(login[1]);
  }

  return null;
}

function cleanPromptLine(line: string): string {
  const cleaned = line
    .replace(/^[│┃|╭╮╰╯┌┐└┘─❯›>→▶*•═\s]+|[│┃|╭╮╰╯┌┐└┘─═\s]+$/g, "")
    .replace(/^[●◉]\s+(?=\d{1,2}[.)]\s)/, "")
    .trim();
  return cleaned.length > 140 ? `${cleaned.slice(0, 139).trimEnd()}…` : cleaned;
}

const APPROVAL_WORDING =
  /do you want to |would you like to (?:run|make|proceed|continue|allow|apply)|\brun (?:this |the following )?command[?.!]?|\ballow |\((?:y\/n|yes\/no)\)|\[(?:y\/n|Y\/n|y\/N)\]|^(?:[❯›>→▶●◉*•]\s*)?[1-9][.)]\s*(?:yes|allow|approve|proceed|run|confirm|accept|continue)\b|\b(?:don['’]t ask again|do not ask again|this command|this edit|always allow|overwrite)\b/i;

/** Whether a waiting prompt explicitly matches a benign folder-trust or sign-in prompt. */
export function isFreeWaitingPrompt(waiting: string | undefined): boolean {
  const text = (waiting ?? "").trim();
  if (!text) return false;
  const prompt = text.includes("\n") ? detectWaitingPrompt(text) : cleanPromptLine(text);
  if (!prompt || APPROVAL_WORDING.test(prompt)) return false;
  return TRUST_LINE_PATTERNS.some((pattern) => pattern.test(prompt)) || LOGIN_LINE_PATTERN.test(prompt);
}

/** Whether a detected prompt is only a line that asks to sign in ("Please run /login"): the CLI's own prompt is open under it. */
export function isSignInLine(waiting: string): boolean {
  return LOGIN_LINE_PATTERN.test(cleanPromptLine(waiting));
}

/**
 * Whether a plan may answer this prompt without the person's Go. `/trust` and the Trust button are the
 * person's own word and answer every trust question (isFreeWaitingPrompt).
 */
export function answersWithoutGo(waiting: string | undefined): boolean {
  if (!isFreeWaitingPrompt(waiting)) return false;
  const text = (waiting ?? "").trim();
  const prompt = (text.includes("\n") ? detectWaitingPrompt(text) : null) ?? cleanPromptLine(text);
  return !TRUST_NEEDS_GO_PATTERNS.some((pattern) => pattern.test(prompt));
}

/** Whether a detected waiting prompt or screen asks to approve a tool, command or edit (not folder trust or sign-in). */
export function isApprovalPrompt(waitingOrScreen: string): boolean {
  const text = waitingOrScreen.trim();
  if (!text) return false;
  const prompt = text.includes("\n") ? detectWaitingPrompt(text) : (detectWaitingPrompt(text) ?? cleanPromptLine(text));
  if (!prompt || isFreeWaitingPrompt(prompt)) return false;
  return /do you want to |would you like to (?:run|make|proceed|continue|allow|apply)|\brun (?:this |the following )?command[?.!]?|allow |\((?:y\/n|yes\/no)\)|\[(?:y\/n|Y\/n|y\/N)\]|(?:^|\n)\s*(?:[❯›>→▶●◉*•]\s*)?[1-9][.)]\s*(?:yes|allow|approve|proceed|run|confirm|accept|continue)\b|\?$/i.test(
    prompt,
  );
}

const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const CONVERSATION_LOCK_PATTERNS: readonly RegExp[] = [
  /\bthis conversation is (?:already )?open in another (?:app|window|terminal|instance|process)\b/i,
  /\bclose it there and press r to continue here\b/i,
  /\b(?:this )?conversation is locked\b/i,
  /\b(?:this )?session is (?:already open|locked|already in use)\b/i,
  /\balready in use by another (?:process|session|instance|app|terminal)\b/i,
];

/**
 * Detect an interactive CLI conversation/session lock banner (such as Codex's
 * "🔒 This conversation is open in another app / Close it there and press R to continue here.").
 * Returns a clean concise lock reason when locked, or null otherwise.
 */
export function detectConversationLock(text: string): string | null {
  const stripped = (text ?? "").replace(ANSI_ESCAPE, "").trim();
  if (!stripped) return null;
  const lines = stripped
    .split(/\r?\n/)
    .map((raw) => raw.trim())
    .filter(Boolean)
    .slice(-40);
  const nonCode: string[] = [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i];
    // Skip diff / comment / quote lines so source code mentioning lock strings isn't mistaken for a TUI lock banner.
    if (/^(?:[+-]{1,3}\s|\/\/|\/\*|\*\s|#\s|>\s)/.test(raw)) continue;
    const cleaned = cleanPromptLine(raw.replace(/^[🔒🔐⚠!]+\s*/u, ""));
    if (!cleaned) continue;
    nonCode.unshift(cleaned);
    for (const pattern of CONVERSATION_LOCK_PATTERNS) {
      if (pattern.test(cleaned)) {
        if (/close it there and press r to continue here/i.test(cleaned) && i > 0) {
          const prev = cleanPromptLine(lines[i - 1].replace(/^[🔒🔐⚠!]+\s*/u, ""));
          if (prev && /conversation|session|locked|open in another/i.test(prev)) return prev;
        }
        return cleaned;
      }
    }
  }
  if (!nonCode.length) return null;
  const collapsed = nonCode.join(" ").replace(/\s+/g, " ").trim();
  for (const pattern of CONVERSATION_LOCK_PATTERNS) {
    const match = pattern.exec(collapsed);
    if (match) return cleanPromptLine(match[0]);
  }
  return null;
}

export interface KeyAction {
  data: string;
  label: string;
  interrupts?: boolean;
}

const MENU_YES = /^(?:yes|trust|allow|approve|proceed|continue)\b/i;
const MENU_NO = /^(?:no|exit|deny|reject|cancel|don't|do not|back)\b/i;

/** The rows of the screen's last menu without numbers, and which one is highlighted; null when there is none. */
function arrowMenu(screen: string): { rows: string[]; at: number } | null {
  const lines = screen.split(/\r?\n/).map((line) => line.replace(/[\s│┃|]+$/, ""));
  const marked = lines.findLastIndex((line) => /^[\s│┃|]*[❯›>]\s+\S/.test(line));
  if (marked < 0) return null;
  const column = lines[marked].search(/(?<=[❯›>]\s+)\S/);
  const option = (line: string | undefined) => (line && /^[\s│┃|❯›>]*$/.test(line.slice(0, column)) && /\S/.test(line.charAt(column)) ? line.slice(column) : null);
  let first = marked;
  while (option(lines[first - 1])) first -= 1;
  const rows: string[] = [];
  for (let at = first; option(lines[at]); at += 1) rows.push(option(lines[at])!);
  return rows.length > 1 ? { rows, at: marked - first } : null;
}

const arrows = (by: number) => (by > 0 ? "\x1b[B" : "\x1b[A").repeat(Math.abs(by));

/**
 * The keys that answer a menu without numbers, from the row highlighted now ("❯ No, exit" above "Yes, I
 * trust this folder": Claude Code's trust question starts on No). "none" when the screen has no such
 * menu; null when it has one that says neither yes nor no, where a guess would pick the wrong row.
 */
function menuAnswer(screen: string, want: "yes" | "no"): string | "none" | null {
  // Kimi Code asks whether a swarm starts with approvals on: yes is Always Ask, and its first,
  // highlighted row is the opposite. The rows have descriptions between them.
  if (/start a swarm task with approvals on\?/i.test(screen)) {
    if (want === "no") return "\x1b";
    const marked = screen.split(/\r?\n/).findLast((line) => /^[\s│┃|]*[❯›>]\s+\S/.test(line)) ?? "";
    if (/start in always ask/i.test(marked)) return "\r";
    return /switch to never ask/i.test(marked) ? `${arrows(1)}\r` : null;
  }
  const menu = arrowMenu(screen);
  if (!menu) return "none";
  const yes = menu.rows.findIndex((row) => MENU_YES.test(row));
  const no = menu.rows.findIndex((row) => MENU_NO.test(row));
  if (yes >= 0 && no >= 0) return `${arrows((want === "yes" ? yes : no) - menu.at)}\r`;
  if (/\((?:y\/n|yes\/no)\)|\[(?:y\/n)\]/i.test(screen)) return "none";
  return want === "no" ? "\x1b" : null;
}

/** The highlighted row of a numbered menu that is open ("› 1. Update now" over "2. Skip"): whatever the menu asks, Enter would pick that. */
function menuRow(screen: string): string | null {
  const lines = screen.split(/\r?\n/).filter((line) => line.trim()).slice(-36);
  const marked = lines.findLastIndex((line) => /^[\s│┃|]*(?:[❯›>→▶]\s*|[●◉*•]\s+)\d+[.)]\s+\S/.test(line));
  const open = marked >= 0 && lines.slice(Math.max(0, marked - 12), marked + 13).some((line) => /^[\s│┃|]*\d+[.)]\s+\S/.test(line));
  return open ? cleanPromptLine(lines[marked].trim()) : null;
}

/** Whether a numbered menu is open with one of its rows highlighted. */
export function numberedMenuOpen(screen: string): boolean {
  return menuRow(screen) !== null;
}

/** What a screen, or the end of one, asks a person, in its own words: a prompt, a sign-in, or the highlighted row of a menu. */
export function openPrompt(screen: string): string | null {
  return detectWaitingPrompt(screen) ?? menuRow(screen);
}

const CHOICES = [/\((?:y\/n|yes\/no)\)|\[(?:y\/n|yes\/no)\]/i, /^[\s│┃|]*[❯›>●◉→▶]\s*(?:yes|no|allow|approve|accept|deny|reject|proceed|cancel|trust)\b/i];

/**
 * Whether what asks a person something offers its answers: a menu, a marked "Yes" or "(y/n)".
 * Without them it can also be how an answer ends ("Do you want to run it now?"), over an input box
 * that takes text.
 */
export function choicesOpen(screen: string): boolean {
  const lines = screen.split(/\r?\n/).filter((line) => line.trim()).slice(-36);
  return numberedMenuOpen(screen) || lines.some((line) => CHOICES.some((choice) => choice.test(line)));
}

/** Whether a screen, or the end of one, asks a person something. A sign-in line alone doesn't: it can stand there for good. */
export function asksPerson(screen: string): boolean {
  const waiting = detectWaitingPrompt(screen);
  return (waiting !== null && !isSignInLine(waiting)) || numberedMenuOpen(screen);
}

/**
 * Turn a `key` step's `prompt` into the exact bytes to write to the PTY. On numbered TUI menus
 * where option 1 is already highlighted ("❯ 1. Yes"), "yes" presses Enter; on y/n prompts, "y\r".
 * "trust" (`/trust`, the Trust button) is yes to a menu, and a bare Enter where there is none. Null when
 * the words name no key, or the menu on the screen says neither yes nor no.
 */
const PERMANENT_KEY_WORDS =
  /\b(?:always|don['’]t ask|do not ask|never ask|auto(?:matic(?:ally)?)?[ -]?(?:mode|accept|approve|run)|remember|persist|from now on|in (?:the )?future|all (?:edits|commands|files|tools|future)|every ?time|(?:this|the|entire|whole) (?:session|conversation|project|chat)|bypass|yolo|full access|approve for me)\b/i;

export function keySequenceFor(said: string | undefined, screen = ""): KeyAction | null {
  const raw = (said ?? "").trim();
  if (!raw) return null;
  const key = raw.toLowerCase().replace(/[.!]+$/g, "").trim();
  if (PERMANENT_KEY_WORDS.test(key)) return null;
  const tail = screen.split(/\r?\n/).slice(-36).join("\n");
  const numberedMenu = /(?:[❯›>→▶●◉*•]\s*)?1[.)]\s*(?:yes|allow|approve|trust|proceed|run|confirm|accept|continue)\b/i.test(tail);

  const yesAction = (word: string): KeyAction | null => {
    const answer = numberedMenu ? "\r" : menuAnswer(tail, "yes");
    if (answer === null) return null;
    if (answer === "none") return word === "trust" ? { data: "\r", label: "Enter" } : { data: "y\r", label: "Yes" };
    return { data: answer, label: "Yes" };
  };
  const noAction = (): KeyAction => {
    if (!numberedMenu) {
      const answer = menuAnswer(tail, "no");
      return { data: answer === "none" || answer === null ? "n\r" : answer, label: "No" };
    }
    // The menu's own "No" wherever it is (Claude Code's is 3 or 4, after kinds of Yes). Without one,
    // Escape: "n" does nothing in such a menu and the Enter after it would take the highlighted Yes.
    const no = /(?:^|\n|\s)([1-9])[.)]\s*(?:no|deny|reject|cancel|don['’]t|do not)\b/i.exec(tail);
    return no ? { data: `${no[1]}\r`, label: "No" } : { data: "\x1b", label: "No" };
  };

  if (
    /^(?:y|yes|yep|yeah|ok|okay|approve|allow|confirm|trust|proceed|accept|run)$/.test(key) ||
    /^(?:yes,\s*(?:run|proceed|allow|approve|continue|accept|confirm)\b|run (?:this |the following )?command$|allow (?:this )?once$)/.test(key)
  ) {
    return yesAction(key);
  }
  if (/^(?:n|no|nope|deny|reject|decline|cancel|dont|don['’]t)$/.test(key) || /^no,\s*(?:cancel|exit|deny|reject|decline|and\b)/.test(key)) {
    return noAction();
  }
  const numberedEcho = /^([1-9])[.)]\s+(.+)$/.exec(key);
  if (numberedEcho) {
    const [, num, label] = numberedEcho;
    if (num === "1" && /^(?:yes|allow|approve|accept|proceed|continue|trust|run|confirm)\b/i.test(label)) {
      return yesAction("yes");
    }
    if (/^(?:no|exit|deny|reject|decline|cancel|don['’]t|do not|abort)\b/i.test(label)) {
      return screen.trim() ? noAction() : { data: `${num}\r`, label: "No" };
    }
    return { data: `${num}\r`, label: `Option ${num}` };
  }
  if (/^(?:enter|return)$/.test(key)) return { data: "\r", label: "Enter" };
  if (/^(?:esc|escape)$/.test(key)) return { data: "\x1b", label: "Escape" };
  if (/^(?:ctrl\+c|ctrl-c|control\+c|interrupt|sigint)$/.test(key)) return { data: "\x03", label: "Ctrl+C", interrupts: true };
  if (/^tab$/.test(key)) return { data: "\t", label: "Tab" };
  if (/^up$/.test(key)) return { data: "\x1b[A", label: "Up" };
  if (/^down$/.test(key)) return { data: "\x1b[B", label: "Down" };
  const optionNum = /^(?:option\s+|#)?([1-9])$/.exec(key);
  if (optionNum) return { data: `${optionNum[1]}\r`, label: `Option ${optionNum[1]}` };
  return null;
}

/** A path argument that stays inside the folder: not a flag, not absolute, not from home, never climbing out. */
function isLocalPath(token: string): boolean {
  if (!token || token.startsWith("/") || token.startsWith("~") || token.startsWith("-")) return false;
  return !token.split("/").includes("..");
}

const PKG_RUN_SCRIPT = /^(?:test|build|lint|typecheck|check)(?::[\w.-]+)?$/;
const PKG_FLAGS = new Set(["-s", "-q", "--silent", "--quiet", "--run", "--if-present", "--noEmit", "--ci", "--watch=false", "--watchAll=false", "--no-cache"]);
const CARGO_FLAGS = new Set(["-q", "--quiet", "-v", "--verbose", "--workspace", "--all-targets", "--tests", "--lib", "--bins", "--offline", "--locked", "--frozen", "--no-run", "--keep-going"]);
const GO_FLAGS = new Set(["-v", "-race", "-short", "-failfast", "-json", "-cover"]);
const PYTEST_FLAGS = new Set(["-q", "--quiet", "-v", "--verbose", "-x", "--exitfirst", "--no-header", "--collect-only", "--co", "--tb=short", "--tb=line", "--tb=no"]);
const GIT_FLAGS: Record<"status" | "log" | "diff" | "show" | "rev-parse", ReadonlySet<string>> = {
  status: new Set(["-s", "--short", "-b", "--branch", "--porcelain", "-uno", "-uall", "-u", "--untracked-files"]),
  log: new Set(["--oneline", "--stat", "--shortstat", "--numstat", "--name-only", "--name-status", "--graph", "--decorate", "--no-merges", "--first-parent", "--all", "--abbrev-commit", "--reverse"]),
  diff: new Set(["--stat", "--shortstat", "--numstat", "--name-only", "--name-status", "--summary", "--cached", "--staged", "--check", "--color=never", "--no-ext-diff"]),
  show: new Set(["--stat", "--shortstat", "--numstat", "--name-only", "--name-status", "--oneline", "--no-patch", "-s", "--no-ext-diff"]),
  "rev-parse": new Set(["--short", "--abbrev-ref", "--show-toplevel", "--git-dir", "--is-inside-work-tree", "--verify", "-q", "--quiet", "--show-prefix"]),
};
const GIT_BRANCH_FLAGS = new Set(["-a", "-r", "-v", "-vv", "--list", "--show-current"]);
const CAT_FLAGS = new Set(["-n", "-b", "-s", "-T", "-E", "--number"]);
const WC_FLAGS = new Set(["--lines", "--words", "--bytes", "--chars"]);
const LS_FLAGS = new Set(["--all", "--almost-all", "--directory", "--human-readable", "--classify"]);
const TREE_FLAGS = new Set(["--dirsfirst", "--noreport"]);

function isSafeGitArg(token: string, afterDashDash: boolean): boolean {
  if (!token || !/^[\w./~^@:-]+$/.test(token)) return false;
  if (afterDashDash) return isLocalPath(token);
  if (token.startsWith("-") || token.startsWith("/") || token.startsWith("~") || token.startsWith("..")) return false;
  if (token.split("/").includes("..") || /[/:]~/.test(token)) return false;
  const colon = token.indexOf(":");
  if (colon !== -1) {
    const rev = token.slice(0, colon);
    const objPath = token.slice(colon + 1);
    if (rev && !isSafeGitArg(rev, false)) return false;
    return isLocalPath(objPath);
  }
  return true;
}

function isSafeGitSub(sub: string, args: string[]): boolean {
  if (sub === "remote") return args.length === 1 && args[0] === "-v";
  if (sub === "branch") return args.every((t) => GIT_BRANCH_FLAGS.has(t));
  if (!(sub in GIT_FLAGS)) return false;
  const subKey = sub as keyof typeof GIT_FLAGS;
  const flags = GIT_FLAGS[subKey];
  let afterDashDash = false;
  for (const token of args) {
    if (!afterDashDash && token === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && token.startsWith("-")) {
      if (flags.has(token)) continue;
      if (subKey === "log" && /^(?:-\d+|-n\d+|--max-count=\d+)$/.test(token)) continue;
      if (subKey === "diff" && /^-U\d+$/.test(token)) continue;
      return false;
    }
    if (!isSafeGitArg(token, afterDashDash)) return false;
  }
  return true;
}

function isSafeShellPart(part: string): boolean {
  if (part === "pwd" || part === "git --version" || part === "node --version") return true;
  const [cmd, ...rest] = part.split(/\s+/);
  if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn" || cmd === "bun") {
    const [sub, ...args] = rest;
    if (!sub) return false;
    let tail = args;
    if (sub === "run") {
      if (!args[0] || !PKG_RUN_SCRIPT.test(args[0])) return false;
      tail = args.slice(1);
    } else if (!/^(?:test|t|build|lint|typecheck|check)$/.test(sub)) {
      return false;
    }
    return tail.every((t, i) => (t === "--" && i < tail.length - 1) || PKG_FLAGS.has(t));
  }
  if (cmd === "cargo") {
    const [sub, ...args] = rest;
    return !!sub && /^(?:test|build|check|clippy)$/.test(sub) && args.every((t) => CARGO_FLAGS.has(t));
  }
  if (cmd === "go") {
    const [sub, ...args] = rest;
    return !!sub && /^(?:test|build|vet)$/.test(sub) && args.every((t) => (t.startsWith("-") ? GO_FLAGS.has(t) || /^-count=\d+$/.test(t) : isLocalPath(t)));
  }
  if (cmd === "pytest" || ((cmd === "python" || cmd === "python3") && rest[0] === "-m" && rest[1] === "pytest")) {
    const args = cmd === "pytest" ? rest : rest.slice(2);
    return args.every((t) => (t.startsWith("-") ? PYTEST_FLAGS.has(t) || /^--maxfail=\d+$/.test(t) : isLocalPath(t)));
  }
  if (cmd === "git") {
    const [sub, ...args] = rest;
    return !!sub && isSafeGitSub(sub, args);
  }
  if (cmd === "mkdir") {
    const args = rest[0] === "-p" || rest[0] === "--parents" ? rest.slice(1) : rest;
    return args.length > 0 && args.every(isLocalPath);
  }
  if (cmd === "ls" || cmd === "cat" || cmd === "wc" || cmd === "head" || cmd === "tail" || cmd === "tree") {
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      if (!t.startsWith("-")) {
        if (!isLocalPath(t)) return false;
        continue;
      }
      if (cmd === "ls" && (LS_FLAGS.has(t) || /^-[alh1trSRdF]+$/.test(t))) continue;
      if (cmd === "cat" && CAT_FLAGS.has(t)) continue;
      if (cmd === "wc" && (WC_FLAGS.has(t) || /^-[lwcL]+$/.test(t))) continue;
      if ((cmd === "head" || cmd === "tail") && (/^-(?:\d+|n\d+|-lines=\d+|q|-quiet)$/.test(t) || (t === "-n" && /^\d+$/.test(rest[++i] ?? "")))) continue;
      if (cmd === "tree" && (TREE_FLAGS.has(t) || /^-(?:[acdfghlpqrstuDFQ]+|L\d+)$/.test(t) || (t === "-L" && /^\d+$/.test(rest[++i] ?? "")))) continue;
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Whether a `shell` step can run without asking for Go (in a call, or in "Just go"): a blank shell,
 * or commands each on the list above joined by `&&`. Anything else waits for Go: deleting, moving,
 * installing, pushing, redirecting, piping, substituting, quoting, unknown flags, and every program not named here.
 */
export function isSafeShellCommand(command: string | undefined): boolean {
  const text = (command ?? "").trim();
  if (!text) return true;
  const parts = text.split("&&").map((part) => part.trim());
  return parts.every((part) => part !== "" && !/[;|&<>`$\\(){}[\]\n\r*?!'"]/.test(part) && isSafeShellPart(part));
}

export type ClosePanesScope = "exited" | "idle" | "stale" | "all";

export type WorkbenchAction =
  | { op: "mkdir"; folder: string }
  | { op: "branch"; branch: string }
  | { op: "browser-open"; url: string; target?: "browser" | "dock"; newTab?: boolean }
  | { op: "browser-cmd"; command: "reload" | "back" | "forward" | "stop" | "new-tab" | "close-tab" | "zoom-in" | "zoom-out" | "zoom-reset" | "reopen-tab" | "play-pause" | "picture-in-picture" | "toggle-mute" | "sleep-idle-tabs" | "toggle-bookmarks-bar"; target?: "browser" | "dock" }
  | { op: "side"; tab: "files" | "browser" | "preview" | "close" }
  | { op: "viewer-open"; target?: string; kind?: string; mode?: "docked" | "expanded" | "fullscreen"; line?: number }
  | { op: "viewer-mode"; mode: "docked" | "expanded" | "fullscreen" }
  | { op: "viewer-nav"; direction: "next" | "prev" }
  | { op: "pane"; action: "split-right" | "split-down" | "zoom" | "close" | "focus-next" | "focus-prev"; target?: string; scope?: ClosePanesScope; force?: boolean }
  | { op: "close-panes"; scope: ClosePanesScope; target?: string; force?: boolean }
  | { op: "pane-layout"; layout: "tile-panes" | "one-row" | "single-pane" }
  | { op: "continue-cutoff"; target?: string }
  | { op: "ramble-send"; target?: string }
  | { op: "ramble-delete"; target?: string }
  | { op: "ramble-clear" }
  | { op: "diff"; target: string }
  | { op: "open-folder" }
  | { op: "start-service"; target: string }
  | { op: "stop-service"; target: string }
  | { op: "check-updates" }
  | { op: "mark-reviewed" }
  | { op: "undo"; token?: string };

export type WorkbenchParsedAction = WorkbenchAction;

/**
 * Whether a page is on this computer (a dev server, say): localhost, 127.x, ::1 or 0.0.0.0, read
 * from the parsed address so `localhost.example.com` or `user@example.com` doesn't pass.
 */
export function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || host === "0.0.0.0" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function normalizePreviewUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
  if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/\S*)?$/i.test(trimmed)) return `http://${trimmed}`;
  if (/^:\d{2,5}(?:\/\S*)?$/.test(trimmed)) return `http://localhost${trimmed}`;
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s]*)?$/i.test(trimmed)) return `https://${trimmed}`;
  return null;
}

/**
 * Parse a `workbench` step into a concrete VibeForge UI/workspace operation, or null when unclear.
 */
export function parseWorkbenchAction(input: {
  action?: string;
  prompt?: string;
  target?: string;
  folder?: string;
  branch?: string;
  options?: string;
  scope?: string;
  force?: boolean;
}): WorkbenchAction | null {
  const action = (input.prompt || input.action || "").trim();
  const lower = action.toLowerCase().replace(/[.!]+$/g, "").trim();
  const explicitAct = (input.action ?? "").trim().toLowerCase().replace(/[.!]+$/g, "").trim();
  const target = (input.target ?? "").trim();
  const folder = (input.folder ?? "").trim();
  const branch = (input.branch ?? "").trim();
  const rawOptions = (input.options ?? "").toLowerCase();
  const wantsDock = /\btarget\s*=\s*(?:dock|preview)\b/.test(rawOptions);
  const wantsNewTab = /\bnewtab\s*=\s*(?:true|1|yes|on)\b/.test(rawOptions);
  const wantsForce = input.force === true || /\bforce\s*=\s*(?:true|1|yes|on)\b/.test(rawOptions);
  const rawScope = ((input.scope ?? "").trim().toLowerCase() || /\bscope\s*=\s*(exited|idle|stale|all)\b/.exec(rawOptions)?.[1] || "");
  const explicitScope: ClosePanesScope | undefined =
    rawScope === "exited" || rawScope === "idle" || rawScope === "stale" || rawScope === "all" ? rawScope : undefined;
  const browserTarget: "browser" | "dock" = wantsDock ? "dock" : "browser";
  const argFor = (matchedExplicit: boolean) => (target || (matchedExplicit ? (input.prompt ?? "").trim() : "")).trim();

  if (/^(?:tile[- ]?panes?|tile[- ]?terminals?|grid[- ]?(?:panes?|layout)|arrange[- ]?(?:panes?|terminals?))$/.test(lower) || /^(?:tile[- ]?panes?|tile[- ]?terminals?)$/.test(explicitAct)) {
    return { op: "pane-layout", layout: "tile-panes" };
  }
  if (/^(?:one[- ]?row|single[- ]?row|row[- ]?(?:panes?|layout)|column[- ]?panes?|side[- ]?by[- ]?side)$/.test(lower) || /^(?:one[- ]?row|column[- ]?panes?)$/.test(explicitAct)) {
    return { op: "pane-layout", layout: "one-row" };
  }
  if (/^(?:single[- ]?pane|one[- ]?pane|solo[- ]?pane)$/.test(lower) || /^(?:single[- ]?pane)$/.test(explicitAct)) {
    return { op: "pane-layout", layout: "single-pane" };
  }
  if (/^(?:continue[- ]?cut[- ]?off(?:[- ]?(?:runs?|sessions?))?|resume[- ]?cut[- ]?off(?:[- ]?(?:runs?|sessions?))?|reopen[- ]?cut[- ]?off(?:[- ]?(?:runs?|sessions?))?)$/.test(lower)) {
    return target ? { op: "continue-cutoff", target } : { op: "continue-cutoff" };
  }
  if (/^(?:continue[- ]?cut[- ]?off|resume[- ]?cut[- ]?off)$/.test(explicitAct)) {
    const t = argFor(true);
    return t ? { op: "continue-cutoff", target: t } : { op: "continue-cutoff" };
  }
  if (/^(?:continue[- ]?cut[- ]?off|resume[- ]?cut[- ]?off)\s+(.+)$/i.test(lower)) {
    const rest = action.replace(/^(?:continue|resume)[- ]?cut[- ]?off\s+/i, "").trim();
    return rest ? { op: "continue-cutoff", target: rest } : { op: "continue-cutoff" };
  }
  if (/^(?:ramble[- ]?clear|clear[- ]?rambles?|clear[- ]?ramble[- ]?inbox)$/.test(lower) || /^(?:ramble[- ]?clear|clear[- ]?rambles?)$/.test(explicitAct)) {
    return { op: "ramble-clear" };
  }
  if (/^(?:ramble[- ]?send|send[- ]?ramble)$/.test(lower)) {
    return target ? { op: "ramble-send", target } : { op: "ramble-send" };
  }
  if (/^(?:ramble[- ]?send|send[- ]?ramble)$/.test(explicitAct)) {
    const t = argFor(true);
    return t ? { op: "ramble-send", target: t } : { op: "ramble-send" };
  }
  if (/^(?:ramble[- ]?send|send[- ]?ramble)\s+(.+)$/i.test(lower)) {
    const rest = action.replace(/^(?:ramble[- ]?send|send[- ]?ramble)\s+/i, "").trim();
    return rest ? { op: "ramble-send", target: rest } : { op: "ramble-send" };
  }
  if (/^(?:ramble[- ]?delete|ramble[- ]?remove|delete[- ]?ramble|remove[- ]?ramble)$/.test(lower)) {
    return target ? { op: "ramble-delete", target } : { op: "ramble-delete" };
  }
  if (/^(?:ramble[- ]?delete|ramble[- ]?remove|delete[- ]?ramble|remove[- ]?ramble)$/.test(explicitAct)) {
    const t = argFor(true);
    return t ? { op: "ramble-delete", target: t } : { op: "ramble-delete" };
  }
  if (/^(?:ramble[- ]?delete|ramble[- ]?remove|delete[- ]?ramble|remove[- ]?ramble)\s+(.+)$/i.test(lower)) {
    const rest = action.replace(/^(?:ramble[- ]?(?:delete|remove)|(?:delete|remove)[- ]?ramble)\s+/i, "").trim();
    return rest ? { op: "ramble-delete", target: rest } : { op: "ramble-delete" };
  }

  if (/^(?:undo|undo[- ]?delete|undo[- ]?last|restore[- ]?deleted)$/.test(lower)) {
    return target ? { op: "undo", token: target } : { op: "undo" };
  }
  if (/^(?:mark[- ]?reviewed|mark all reviewed|clear inbox|review all)$/.test(lower)) {
    return { op: "mark-reviewed" };
  }
  if (/^(?:mkdir|make[- ]?folder|create[- ]?folder|new[- ]?folder|folder)$/.test(lower) || (!lower && folder)) {
    const dir = folder || target;
    return dir ? { op: "mkdir", folder: dir } : null;
  }
  if (lower.startsWith("mkdir ")) {
    const dir = folder || action.slice(6).trim();
    return dir ? { op: "mkdir", folder: dir } : null;
  }
  if (/^(?:branch|open[- ]?branch|checkout|switch[- ]?branch)$/.test(lower) || (!lower && branch)) {
    const name = branch || target;
    return name ? { op: "branch", branch: name } : null;
  }
  if (/^(?:reload[- ]?preview|refresh[- ]?preview|dock[- ]?reload|reload[- ]?dock)$/.test(lower)) {
    return { op: "browser-cmd", command: "reload", target: "dock" };
  }
  if (/^(?:reload|refresh|reload[- ]?browser|refresh[- ]?browser)$/.test(lower)) {
    return { op: "browser-cmd", command: "reload", target: browserTarget };
  }
  if (/^(?:browser[- ]?back|back)$/.test(lower)) return { op: "browser-cmd", command: "back", target: browserTarget };
  if (/^(?:browser[- ]?forward|forward)$/.test(lower)) return { op: "browser-cmd", command: "forward", target: browserTarget };
  if (/^(?:browser[- ]?stop|stop[- ]?loading)$/.test(lower)) return { op: "browser-cmd", command: "stop", target: browserTarget };
  if (/^(?:new[- ]?tab|open[- ]?new[- ]?tab)$/.test(lower)) return { op: "browser-cmd", command: "new-tab", target: "browser" };
  if (/^(?:close[- ]?tab)$/.test(lower)) return { op: "browser-cmd", command: "close-tab", target: "browser" };
  if (/^(?:zoom[- ]?in|browser[- ]?zoom[- ]?in)$/.test(lower)) return { op: "browser-cmd", command: "zoom-in", target: "browser" };
  if (/^(?:zoom[- ]?out|browser[- ]?zoom[- ]?out)$/.test(lower)) return { op: "browser-cmd", command: "zoom-out", target: "browser" };
  if (/^(?:zoom[- ]?reset|reset[- ]?zoom|browser[- ]?zoom[- ]?reset)$/.test(lower)) return { op: "browser-cmd", command: "zoom-reset", target: "browser" };
  if (/^(?:re-?open[- ]?(?:closed[- ]?)?tab)$/.test(lower)) return { op: "browser-cmd", command: "reopen-tab", target: "browser" };
  if (/^(?:play[- ]?pause|(?:play|pause)(?:[- ]?(?:video|music|media))?)$/.test(lower)) return { op: "browser-cmd", command: "play-pause", target: "browser" };
  if (/^(?:picture[- ]?in[- ]?picture|pip)$/.test(lower)) return { op: "browser-cmd", command: "picture-in-picture", target: "browser" };
  if (/^(?:(?:un)?mute(?:[- ]?tab)?|toggle[- ]?mute)$/.test(lower)) return { op: "browser-cmd", command: "toggle-mute", target: "browser" };
  if (/^(?:sleep[- ]?(?:idle|background|inactive)[- ]?tabs|sleep[- ]?tabs)$/.test(lower)) return { op: "browser-cmd", command: "sleep-idle-tabs", target: "browser" };
  if (/^(?:toggle[- ]?bookmarks[- ]?bar|(?:show|hide)[- ]?bookmarks[- ]?bar|bookmarks[- ]?bar)$/.test(lower)) {
    return { op: "browser-cmd", command: "toggle-bookmarks-bar", target: "browser" };
  }
  if (/^(?:start[- ]?service|run[- ]?service)$/.test(lower) || /^(?:start[- ]?service|run[- ]?service)$/.test(explicitAct)) {
    const svc = argFor(/^(?:start[- ]?service|run[- ]?service)$/.test(explicitAct));
    return svc ? { op: "start-service", target: svc } : null;
  }
  if (/^(?:start[- ]?service|run[- ]?service)\s+(.+)$/i.test(lower)) {
    const rest = action.replace(/^(?:start|run)[- ]?service\s+/i, "").trim();
    return rest ? { op: "start-service", target: rest } : null;
  }
  if (/^(?:stop[- ]?service|kill[- ]?service)$/.test(lower) || /^(?:stop[- ]?service|kill[- ]?service)$/.test(explicitAct)) {
    const svc = argFor(/^(?:stop[- ]?service|kill[- ]?service)$/.test(explicitAct));
    return svc ? { op: "stop-service", target: svc } : null;
  }
  if (/^(?:stop[- ]?service|kill[- ]?service)\s+(.+)$/i.test(lower)) {
    const rest = action.replace(/^(?:stop|kill)[- ]?service\s+/i, "").trim();
    return rest ? { op: "stop-service", target: rest } : null;
  }
  if (/^(?:files|open[- ]?files|show[- ]?files|side[- ]?files)$/.test(lower)) return { op: "side", tab: "files" };
  if (/^(?:close[- ]?side|hide[- ]?side|close[- ]?panel|hide[- ]?panel|close[- ]?browser|hide[- ]?browser|close[- ]?viewer|hide[- ]?viewer)$/.test(lower)) {
    return { op: "side", tab: "close" };
  }
  const viewerModeOpt = /\bmode\s*=\s*(docked|expanded|fullscreen)\b/.exec(rawOptions)?.[1] as "docked" | "expanded" | "fullscreen" | undefined;
  const viewerKindOpt = /\bkind\s*=\s*([a-z0-9]+)\b/.exec(rawOptions)?.[1];
  const viewerLineRaw = /\bline\s*=\s*(\d+)\b/.exec(rawOptions)?.[1];
  const viewerLineOpt = viewerLineRaw && Number(viewerLineRaw) > 0 ? Number(viewerLineRaw) : undefined;
  if (/^(?:viewer[- ]?expand|expand[- ]?viewer|maximize[- ]?viewer|viewer[- ]?maximize|viewer[- ]?interior)$/.test(lower) || /^(?:viewer[- ]?expand|expand[- ]?viewer)$/.test(explicitAct)) {
    return { op: "viewer-mode", mode: "expanded" };
  }
  if (/^(?:viewer[- ]?full[- ]?screen|full[- ]?screen[- ]?viewer)$/.test(lower) || /^(?:viewer[- ]?full[- ]?screen|full[- ]?screen[- ]?viewer)$/.test(explicitAct)) {
    return { op: "viewer-mode", mode: "fullscreen" };
  }
  if (/^(?:viewer[- ]?restore|restore[- ]?viewer|viewer[- ]?dock|dock[- ]?viewer|exit[- ]?viewer[- ]?full[- ]?screen|shrink[- ]?viewer)$/.test(lower) || /^(?:viewer[- ]?restore|restore[- ]?viewer|viewer[- ]?dock)$/.test(explicitAct)) {
    return { op: "viewer-mode", mode: "docked" };
  }
  if (/^(?:viewer[- ]?next|next[- ]?(?:viewer|file|image|artifact))$/.test(lower) || /^(?:viewer[- ]?next)$/.test(explicitAct)) {
    return { op: "viewer-nav", direction: "next" };
  }
  if (/^(?:viewer[- ]?prev(?:ious)?|prev(?:ious)?[- ]?(?:viewer|file|image|artifact))$/.test(lower) || /^(?:viewer[- ]?prev(?:ious)?)$/.test(explicitAct)) {
    return { op: "viewer-nav", direction: "prev" };
  }
  if (
    /^(?:viewer|open[- ]?viewer|show[- ]?viewer|view[- ]?file|viewer[- ]?open|viewer[- ]?show|show[- ]?in[- ]?viewer)$/.test(lower) ||
    /^(?:viewer|open[- ]?viewer|show[- ]?viewer|view[- ]?file|viewer[- ]?open)$/.test(explicitAct)
  ) {
    const fileTarget = (target || folder || (explicitAct && explicitAct !== lower ? (input.prompt ?? "").trim() : "")).trim();
    return {
      op: "viewer-open",
      ...(fileTarget ? { target: fileTarget } : {}),
      ...(viewerKindOpt ? { kind: viewerKindOpt } : {}),
      ...(viewerModeOpt ? { mode: viewerModeOpt } : {}),
      ...(viewerLineOpt ? { line: viewerLineOpt } : {}),
    };
  }
  if (/^(?:viewer|view[- ]?file|show[- ]?in[- ]?viewer)\s+(.+)$/i.test(action)) {
    const rest = action.replace(/^(?:viewer|view[- ]?file|show[- ]?in[- ]?viewer)\s+/i, "").trim();
    const fileTarget = (target || folder || rest).trim();
    return {
      op: "viewer-open",
      ...(fileTarget ? { target: fileTarget } : {}),
      ...(viewerKindOpt ? { kind: viewerKindOpt } : {}),
      ...(viewerModeOpt ? { mode: viewerModeOpt } : {}),
      ...(viewerLineOpt ? { line: viewerLineOpt } : {}),
    };
  }
  if (/^(?:split|split[- ]?right|split[- ]?row|new[- ]?pane)$/.test(lower)) return { op: "pane", action: "split-right" };
  if (/^(?:split[- ]?down|split[- ]?col|split[- ]?below)$/.test(lower)) return { op: "pane", action: "split-down" };
  if (/^(?:zoom|unzoom|maximize|restore|toggle[- ]?zoom)$/.test(lower)) return { op: "pane", action: "zoom" };
  const bulkCloseMatch =
    /^(?:close[- ]?(?:(exited|idle|stale|all)[- ]?)?(?:panes|terminals)|(prune|clean|clear)[- ]?(?:panes?|terminals?))(?:\s+(.+))?$/.exec(lower) ??
    /^(?:close[- ]?(?:(exited|idle|stale|all)[- ]?)?(?:panes|terminals)|(prune|clean|clear)[- ]?(?:panes?|terminals?))$/.exec(explicitAct);
  if (bulkCloseMatch) {
    const wordScope = bulkCloseMatch[1] as ClosePanesScope | undefined;
    const verb = bulkCloseMatch[2];
    const inferredScope: ClosePanesScope = wordScope ?? (verb === "clear" ? "all" : "stale");
    const inlineTarget = (bulkCloseMatch[3] ?? "").trim();
    const t = target || inlineTarget || (explicitAct && explicitAct !== lower ? (input.prompt ?? "").trim() : "");
    return {
      op: "close-panes",
      scope: explicitScope ?? inferredScope,
      ...(t ? { target: t } : {}),
      ...(wantsForce ? { force: true } : {}),
    };
  }
  if (/^(?:close[- ]?pane|close[- ]?terminal)$/.test(lower) || /^(?:close[- ]?pane|close[- ]?terminal)$/.test(explicitAct)) {
    const t = target || (explicitAct && !/^(?:close[- ]?pane|close[- ]?terminal)$/.test(lower) ? (input.prompt ?? "").trim() : "");
    return {
      op: "pane",
      action: "close",
      ...(t ? { target: t } : {}),
      ...(explicitScope ? { scope: explicitScope } : {}),
      ...(wantsForce ? { force: true } : {}),
    };
  }
  if (/^(?:focus[- ]?next|next[- ]?pane|next[- ]?terminal|switch[- ]?pane)$/.test(lower)) return { op: "pane", action: "focus-next" };
  if (/^(?:focus[- ]?prev|prev[- ]?pane|previous[- ]?pane|previous[- ]?terminal)$/.test(lower)) return { op: "pane", action: "focus-prev" };
  if (/^(?:open[- ]?folder|reveal[- ]?folder|file[- ]?manager|show[- ]?in[- ]?files|xdg[- ]?open)$/.test(lower)) return { op: "open-folder" };
  if (/^(?:check[- ]?updates|check[- ]?for[- ]?updates|updates[- ]?check)$/.test(lower)) return { op: "check-updates" };
  if (/^(?:diff|open[- ]?diff|show[- ]?diff|review)$/.test(lower)) {
    return target ? { op: "diff", target } : null;
  }
  if (/^(?:preview|dock|open[- ]?preview|dock[- ]?open)$/.test(lower)) {
    const url = normalizePreviewUrl(target || folder);
    return url ? { op: "browser-open", url, target: "dock" } : { op: "side", tab: "browser" };
  }
  if (/^(?:browser|open[- ]?url|open[- ]?browser)$/.test(lower)) {
    const url = normalizePreviewUrl(target || folder);
    if (url) return { op: "browser-open", url, target: browserTarget, ...(wantsNewTab ? { newTab: true } : {}) };
    return browserTarget === "dock" ? { op: "side", tab: "browser" } : { op: "browser-open", url: "", target: "browser" };
  }
  if (lower.startsWith("preview ") || lower.startsWith("dock ")) {
    const rest = action.replace(/^(?:preview|dock)\s+/i, "").trim();
    const url = normalizePreviewUrl(rest);
    if (url) return { op: "browser-open", url, target: "dock" };
    if (lower.startsWith("preview ") && rest) {
      return {
        op: "viewer-open",
        target: rest,
        ...(viewerKindOpt ? { kind: viewerKindOpt } : {}),
        ...(viewerModeOpt ? { mode: viewerModeOpt } : {}),
        ...(viewerLineOpt ? { line: viewerLineOpt } : {}),
      };
    }
  }
  if (lower.startsWith("browser ") || lower.startsWith("open ")) {
    const rest = action.replace(/^(?:browser|open)\s+/i, "").trim();
    const url = normalizePreviewUrl(rest);
    if (url) return { op: "browser-open", url, target: browserTarget, ...(wantsNewTab ? { newTab: true } : {}) };
  }
  const directUrl = normalizePreviewUrl(action) ?? normalizePreviewUrl(target);
  if (directUrl && (!lower || /^(?:url|http|https|localhost)/.test(lower) || directUrl === normalizePreviewUrl(action))) {
    return { op: "browser-open", url: directUrl, target: browserTarget, ...(wantsNewTab ? { newTab: true } : {}) };
  }
  return null;
}

/** Whether an `inspect` step asks for plan limits or token usage rather than a workspace, CLI, or copy. */
export function inspectsQuotas(text: string | undefined): boolean {
  // Only when that is all it says ("limits", "plan limits and token usage"): "the rate limit handling"
  // or src/usage.ts is a file or a screen to look at, not the person's plan.
  const words = (text ?? "").trim().toLowerCase().split(/[\s,/&+-]+/).filter(Boolean);
  if (!words.some((word) => /^(?:limits?|quotas?|tokens?|usage)$/.test(word))) return false;
  return words.every((word) => /^(?:plan|plans|limits?|quotas?|tokens?|usage|rate|and|my|the|current|left|remaining)$/.test(word));
}

/**
 * Distill a CLI's raw first-paragraph summary into natural teammate phrasing for spoken call notes:
 * strips stiff AI self-narration openers ("I have examined…", "Done! I updated…") while keeping
 * concrete outcomes and any question the CLI ended with.
 */
export function teammateSummary(reply: string | null | undefined): string {
  const raw = (reply ?? "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  const trimmed = raw
    .replace(/^(?:done[.!]?\s+|summary:\s*|changes(?: made)?:\s*)/i, "")
    .replace(/^(?:i have|i've|i just)\s+(?:completed|finished|updated|implemented|fixed|checked|examined|investigated)\b/i, (match) => {
      const verb = match.split(/\s+/).pop() ?? "";
      return verb ? `${verb[0].toUpperCase()}${verb.slice(1)}` : match;
    })
    .trim();
  return trimmed;
}
