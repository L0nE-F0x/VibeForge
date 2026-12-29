// Tolerant JSON extraction, structural repair, field aliasing, and early-say extraction
// for Viby's planner output. Pure and Node-free so shared/UI/core can reuse it cleanly.

const THINKING_TAGS = /<(?:think|thought)>[\s\S]*?<\/(?:think|thought)>/gi;

/** Remove `<think>...</think>` and `<thought>...</thought>` reasoning blocks before JSON scanning. */
export function stripThinkingTags(raw: string): string {
  return raw.replace(THINKING_TAGS, "").trim();
}

/**
 * Remove only an outer markdown code fence while preserving any nested triple-backtick
 * blocks inside JSON string payloads (such as code examples in prompts or skill briefs).
 */
export function stripCodeFences(raw: string): string {
  const withoutThinking = stripThinkingTags(raw);
  if (!withoutThinking) return "";

  // Case 1: entire text is wrapped in an anchored outer fence.
  const anchored = /^```(?:json|jsonc|javascript|js|ts)?[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*```[ \t]*$/i.exec(withoutThinking);
  if (anchored) return anchored[1].trim();

  // Case 2: prose precedes/follows an outer fenced block — match first opening fence line to LAST closing fence line.
  const open = /(?:^|\r?\n)[ \t]*```(?:json|jsonc|javascript|js|ts)?[ \t]*\r?\n/i.exec(withoutThinking);
  if (open) {
    const afterOpen = withoutThinking.slice(open.index + open[0].length);
    let lastClose = -1;
    for (const m of afterOpen.matchAll(/\r?\n[ \t]*```[ \t]*(?=\r?\n|$)/g)) {
      lastClose = m.index;
    }
    if (lastClose >= 0) {
      const inner = afterOpen.slice(0, lastClose).trim();
      if (inner.startsWith("{") || inner.startsWith("[")) return inner;
    }
  }

  return withoutThinking;
}

const VALID_JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);

/**
 * Repair common LLM JSON formatting mistakes inside an isolated JSON candidate object:
 * - invalid backslash escapes (`\'` -> `'`, invalid `\X` -> `\\X`) inside double-quoted strings
 * - unescaped literal control chars (`\x00-\x1f`) inside double-quoted strings
 * - `//` and `/* *\/` comments outside strings
 * - trailing commas before `}` or `]`
 */
export function repairJsonText(raw: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (ch === "\\") {
        const next = raw[i + 1];
        if (next === undefined) {
          out += "\\\\";
          continue;
        }
        if (next === "'") {
          out += "'";
          i += 1;
          continue;
        }
        if (VALID_JSON_ESCAPES.has(next)) {
          out += `\\${next}`;
          i += 1;
          continue;
        }
        if (next === "u" && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
          out += raw.slice(i, i + 6);
          i += 5;
          continue;
        }
        out += `\\\\${next}`;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        if (ch === "\n") out += "\\n";
        else if (ch === "\r") out += "\\r";
        else if (ch === "\t") out += "\\t";
        else if (ch === "\b") out += "\\b";
        else if (ch === "\f") out += "\\f";
        else out += `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    // Strip `//` single-line comments outside strings
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n" && raw[i] !== "\r") i += 1;
      if (i < raw.length) out += raw[i];
      continue;
    }

    // Strip `/* ... */` block comments outside strings
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }

    // Drop trailing commas before `}` or `]` (skipping whitespace and comments)
    if (ch === ",") {
      let k = i + 1;
      while (k < raw.length) {
        if (/\s/.test(raw[k])) {
          k += 1;
        } else if (raw[k] === "/" && raw[k + 1] === "/") {
          k += 2;
          while (k < raw.length && raw[k] !== "\n" && raw[k] !== "\r") k += 1;
        } else if (raw[k] === "/" && raw[k + 1] === "*") {
          k += 2;
          while (k < raw.length && !(raw[k] === "*" && raw[k + 1] === "/")) k += 1;
          k += 2;
        } else {
          break;
        }
      }
      if (raw[k] === "}" || raw[k] === "]") continue;
    }

    out += ch;
  }
  return out;
}

/**
 * Attempt top-level closure on truncated JSON output ONLY when `steps` is empty or already closed.
 * Never auto-closes an open `steps` array containing partial step objects so a truncated plan
 * cannot execute missing `prompt`/`branch`/`inPlace` fields.
 */
function tryCloseTruncatedJson(raw: string): unknown | null {
  const cleaned = repairJsonText(raw).replace(/,\s*$/, "");
  const stack: Array<"}" | "]"> = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if ((ch === "}" || ch === "]") && stack.at(-1) === ch) stack.pop();
  }
  if (inString || !stack.length || stack.length > 2) return null;
  const openArray = stack.includes("]");
  const suffix = [...stack].reverse().join("");
  try {
    const parsed = JSON.parse(cleaned + suffix) as unknown;
    if (!isRecord(parsed) || !looksLikePlanOrEnvelope(parsed)) return null;
    if (openArray) {
      // Only allow closing an open array when it is completely empty (e.g. `{"say":"Hi","steps":[`).
      const steps = Array.isArray(parsed.steps) ? parsed.steps : Array.isArray(parsed.actions) ? parsed.actions : null;
      if (!steps || steps.length > 0) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Extract balanced or repaired top-level JSON objects from noisy prose, thinking blocks, or fenced blocks.
 */
export function repairJsonObjects(text: string): unknown[] {
  const source = stripCodeFences(text);
  const found: unknown[] = [];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closedAt = -1;
    for (let j = i; j < source.length; j += 1) {
      const ch = source[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          closedAt = j;
          break;
        }
      }
    }
    if (closedAt < 0) {
      const rest = source.slice(i);
      const truncated = tryCloseTruncatedJson(rest);
      if (truncated && typeof truncated === "object" && !Array.isArray(truncated)) {
        found.push(truncated);
        break;
      }
      // Do not walk into inner step objects of a rejected truncated JSON plan object.
      if (/^\{\s*"/.test(rest)) break;
      continue;
    }
    const slice = source.slice(i, closedAt + 1);
    for (const attempt of [slice, repairJsonText(slice)]) {
      try {
        found.push(JSON.parse(attempt));
        i = closedAt;
        break;
      } catch {
        /* try repaired form or continue */
      }
    }
  }
  return found;
}

function asStringBool(value: unknown): unknown {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const low = value.trim().toLowerCase();
    if (low === "true") return true;
    if (low === "false") return false;
  }
  return value;
}

function asScalarString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function asStringList(value: unknown): unknown {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    const items = value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return items.length ? items : undefined;
  }
  return value;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function looksLikePlanOrEnvelope(v: Record<string, unknown>): boolean {
  return (
    v.say !== undefined ||
    v.steps !== undefined ||
    v.actions !== undefined ||
    v.message !== undefined ||
    v.reply !== undefined ||
    v.speech !== undefined ||
    v.plan !== undefined ||
    v.structured_output !== undefined ||
    v.structuredOutput !== undefined
  );
}

function parseWrappedRecord(inner: unknown): Record<string, unknown> | null {
  if (isRecord(inner)) return looksLikePlanOrEnvelope(inner) ? inner : null;
  if (typeof inner === "string") {
    const trimmed = inner.trim();
    if (!trimmed.includes("{")) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed) && looksLikePlanOrEnvelope(parsed)) return parsed;
    } catch {
      const objs = repairJsonObjects(trimmed);
      for (const obj of objs) {
        if (isRecord(obj) && looksLikePlanOrEnvelope(obj)) return obj;
      }
    }
  }
  return null;
}

function normalizeStepOptions(rawOptions: unknown, rawSurface: unknown): unknown {
  const surface = typeof rawSurface === "string" ? rawSurface.trim() : "";
  if (isRecord(rawOptions)) {
    const merged = surface && rawOptions.surface === undefined ? { ...rawOptions, surface } : rawOptions;
    return JSON.stringify(merged);
  }
  if (typeof rawOptions === "string") {
    const trimmed = rawOptions.trim();
    if (!surface) return rawOptions;
    if (!trimmed) return `surface=${surface}`;
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isRecord(parsed)) {
          return JSON.stringify(parsed.surface === undefined ? { ...parsed, surface } : parsed);
        }
      } catch {
        /* fall through to key=value merge */
      }
    }
    return /\bsurface\s*[=:]/i.test(trimmed) ? rawOptions : `${trimmed}, surface=${surface}`;
  }
  if (rawOptions === undefined && surface) return `surface=${surface}`;
  return rawOptions;
}

const ENVELOPE_KEYS = ["structured_output", "structuredOutput", "plan", "output", "data", "result", "text", "response"] as const;

/**
 * Unwrap nested plan envelopes (including double-encoded JSON strings) and normalize unambiguous
 * top-level and step field aliases and primitive scalar types.
 * Unknown step `kind` values are left intact so unknown-step handling still surfaces them.
 */
export function normalizePlanCandidate(value: unknown, validKinds: readonly string[]): unknown {
  if (!isRecord(value)) return value;
  if (value.status === "ERROR" || value.is_error === true) return value;

  let record: Record<string, unknown> = value;
  for (let depth = 0; depth < 4; depth += 1) {
    if (record.say !== undefined || record.steps !== undefined) break;
    let unwrapped = false;
    for (const wrapper of ENVELOPE_KEYS) {
      const inner = parseWrappedRecord(record[wrapper]);
      if (inner) {
        record = inner;
        unwrapped = true;
        break;
      }
    }
    if (!unwrapped) break;
  }

  const validSet = new Set(validKinds);
  const rawSteps = record.steps !== undefined ? record.steps : Array.isArray(record.actions) ? record.actions : undefined;
  const rawSay =
    record.say !== undefined
      ? record.say
      : typeof record.message === "string"
        ? record.message
        : typeof record.reply === "string"
          ? record.reply
          : typeof record.speech === "string"
            ? record.speech
            : undefined;

  if (!Array.isArray(rawSteps)) {
    return rawSay === record.say ? record : { ...record, ...(rawSay !== undefined ? { say: rawSay } : {}) };
  }

  const normalizedSteps = rawSteps.map((item) => {
    if (!isRecord(item)) return item;
    const rawKind =
      typeof item.kind === "string"
        ? item.kind
        : typeof item.type === "string"
          ? item.type
          : typeof item.step === "string"
            ? item.step
            : "";
    const trimmedKind = rawKind.trim();
    const loweredKind = trimmedKind.toLowerCase();
    const kind = validSet.has(loweredKind) ? loweredKind : trimmedKind;

    const engine = item.engine ?? (typeof item.cli === "string" ? item.cli : typeof item.engineId === "string" ? item.engineId : undefined);
    const workspace = item.workspace ?? (typeof item.workspaceId === "string" ? item.workspaceId : typeof item.project === "string" ? item.project : undefined);
    const folder = item.folder ?? (typeof item.path === "string" ? item.path : typeof item.dir === "string" ? item.dir : undefined);

    const rawPrompt =
      item.prompt !== undefined
        ? item.prompt
        : item.command ?? item.cmd ?? item.text ?? item.message ?? item.instruction ?? item.query ?? item.value;
    const prompt = rawPrompt !== undefined ? (asScalarString(rawPrompt) ?? rawPrompt) : undefined;

    const rawTarget =
      item.target !== undefined
        ? item.target
        : item.url ??
          item.setting ??
          (kind === "watch" ? item.watchId : undefined) ??
          (kind === "show" ? item.view : undefined);
    const target = rawTarget !== undefined ? (asScalarString(rawTarget) ?? rawTarget) : undefined;

    const status = item.status !== undefined ? (asScalarString(item.status) ?? item.status) : undefined;
    const name = item.name ?? (typeof item.title === "string" ? item.title : undefined);
    let options = normalizeStepOptions(item.options, item.surface);
    const rawAllow = item.allow ?? item.allowed ?? item.permissions;
    const parsedAllow = rawAllow !== undefined && typeof rawAllow !== "boolean" ? asStringList(rawAllow) : undefined;
    const allow: string[] | undefined =
      typeof rawAllow === "boolean"
        ? [rawAllow ? "all" : "none"]
        : Array.isArray(parsedAllow)
          ? (parsedAllow as string[])
          : undefined;
    if (
      kind === "watch" &&
      allow?.length &&
      (!options || !/\b(?:allow(?:ed)?|permissions?)\s*[=:]/i.test(String(options)))
    ) {
      const clause = `allow=${allow.join(",")}`;
      options = typeof options === "string" && options.trim() ? `${options.trim()}, ${clause}` : clause;
    }
    const rawClosePane = item.closePane ?? item.close_pane;
    if (
      kind === "stop" &&
      rawClosePane !== undefined &&
      asStringBool(rawClosePane) === true &&
      (!options || !/\bclosepane\s*[=:]/i.test(String(options)))
    ) {
      options = typeof options === "string" && options.trim() ? `${options.trim()}, closePane=true` : "closePane=true";
    }
    if (
      kind === "workbench" &&
      typeof item.scope === "string" &&
      item.scope.trim() &&
      (!options || !/\bscope\s*[=:]/i.test(String(options)))
    ) {
      const clause = `scope=${item.scope.trim()}`;
      options = typeof options === "string" && options.trim() ? `${options.trim()}, ${clause}` : clause;
    }
    const rawAutoReply = item.autoReply ?? item.auto_reply;
    const cliMode = item.cliMode ?? (typeof item.cli_mode === "string" ? item.cli_mode : undefined);
    const plannerModel = item.plannerModel ?? (typeof item.planner_model === "string" ? item.planner_model : undefined);
    const plannerEffort = item.plannerEffort ?? (typeof item.planner_effort === "string" ? item.planner_effort : undefined);
    const executorModel = item.executorModel ?? (typeof item.executor_model === "string" ? item.executor_model : undefined);
    const executorEffort = item.executorEffort ?? (typeof item.executor_effort === "string" ? item.executor_effort : undefined);

    return {
      ...item,
      kind,
      ...(engine !== undefined ? { engine } : {}),
      ...(workspace !== undefined ? { workspace } : {}),
      ...(folder !== undefined ? { folder } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(allow !== undefined ? { allow } : {}),
      ...(cliMode !== undefined ? { cliMode } : {}),
      ...(plannerModel !== undefined ? { plannerModel } : {}),
      ...(plannerEffort !== undefined ? { plannerEffort } : {}),
      ...(executorModel !== undefined ? { executorModel } : {}),
      ...(executorEffort !== undefined ? { executorEffort } : {}),
      ...(item.git !== undefined ? { git: asStringBool(item.git) } : {}),
      ...(item.swarm !== undefined ? { swarm: asStringBool(item.swarm) } : {}),
      ...(rawAutoReply !== undefined ? { autoReply: asStringBool(rawAutoReply) } : {}),
      ...(item.inPlace !== undefined ? { inPlace: asStringBool(item.inPlace) } : {}),
      ...(item.after !== undefined ? { after: asStringBool(item.after) } : {}),
      ...(item.places !== undefined ? { places: asStringList(item.places) } : {}),
      ...(item.skills !== undefined ? { skills: asStringList(item.skills) } : {}),
      ...(item.agents !== undefined ? { agents: asStringList(item.agents) } : {}),
    };
  });

  return {
    ...record,
    ...(rawSay !== undefined ? { say: rawSay } : {}),
    steps: normalizedSteps,
    ...(record.hangup !== undefined ? { hangup: asStringBool(record.hangup) } : {}),
    ...(record.confirmWaiting !== undefined ? { confirmWaiting: asStringBool(record.confirmWaiting) } : {}),
  };
}

/**
 * Extract the completed top-level `"say"` field from partial JSON text, matching ONLY at
 * JSON brace depth 1 and bracket depth 0 (never falsely matching `"say"` inside nested steps
 * or prompt strings). Skips leading prose, code fences, and `<think>`/`<thought>` blocks.
 */
export function extractEarlySayFromJsonText(raw: string): string | null {
  const withoutCompleteThink = raw.replace(THINKING_TAGS, "");
  // If an unclosed thinking block is still streaming, never inspect its contents for `"say"`.
  const openThink = /<(?:think|thought)>/i.exec(withoutCompleteThink);
  const text = openThink ? withoutCompleteThink.slice(0, openThink.index) : withoutCompleteThink;

  const firstBrace = text.indexOf("{");
  if (firstBrace < 0) return null;

  let braceDepth = 0;
  let bracketDepth = 0;
  let inString = false;
  let escaped = false;
  let stringStart = -1;

  for (let i = firstBrace; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        const token = text.slice(stringStart, i);
        if (braceDepth === 1 && bracketDepth === 0 && token === "say") {
          let k = i + 1;
          while (k < text.length && /\s/.test(text[k])) k += 1;
          if (text[k] === ":") {
            k += 1;
            while (k < text.length && /\s/.test(text[k])) k += 1;
            if (text[k] === '"') {
              const valStart = k + 1;
              let valEnd = -1;
              let valEsc = false;
              for (let m = valStart; m < text.length; m += 1) {
                const vc = text[m];
                if (valEsc) {
                  valEsc = false;
                  continue;
                }
                if (vc === "\\") {
                  valEsc = true;
                  continue;
                }
                if (vc === '"') {
                  valEnd = m;
                  break;
                }
              }
              if (valEnd < 0) return null;
              try {
                const decoded = JSON.parse(`"${text.slice(valStart, valEnd)}"`) as string;
                return decoded.trim() || null;
              } catch {
                return null;
              }
            }
          }
        }
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      stringStart = i + 1;
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth <= 0) break;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
    }
  }
  return null;
}

export interface EarlySayStreamState {
  /** Unterminated tail of the current NDJSON line (when streaming NDJSON events). */
  pending: string;
  /** Accumulated JSON payload text from stream-json deltas (or raw non-NDJSON output). */
  text: string;
  /** Completed top-level `"say"` once extracted. */
  say: string | null;
  /** Whether Claude `stream-json` envelope lines have been observed. */
  streamJson: boolean;
}

export function createEarlySayState(): EarlySayStreamState {
  return { pending: "", text: "", say: null, streamJson: false };
}

function consumeStreamJsonLine(line: string, state: EarlySayStreamState): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const ev = JSON.parse(trimmed) as Record<string, unknown>;
    if (ev.type === "stream_event" && isRecord(ev.event)) {
      state.streamJson = true;
      const delta = ev.event.delta;
      if (isRecord(delta)) {
        if (typeof delta.partial_json === "string") state.text += delta.partial_json;
        else if (typeof delta.text === "string") state.text += delta.text;
      }
      return true;
    }
    if (ev.type === "content_block_delta" && isRecord(ev.delta)) {
      state.streamJson = true;
      if (typeof ev.delta.partial_json === "string") state.text += ev.delta.partial_json;
      else if (typeof ev.delta.text === "string") state.text += ev.delta.text;
      return true;
    }
    if (ev.type === "result" && isRecord(ev.structured_output) && typeof ev.structured_output.say === "string") {
      state.streamJson = true;
      const done = ev.structured_output.say.trim();
      if (done) state.say = done;
      return true;
    }
    if (ev.type === "item.updated" || ev.type === "item.completed") {
      state.streamJson = true;
      const item = isRecord(ev.item) ? ev.item : null;
      const text = typeof item?.text === "string" ? item.text : typeof ev.delta === "string" ? ev.delta : "";
      if (text) {
        const direct = extractEarlySayFromJsonText(text);
        if (direct) state.say = direct;
        else if (ev.type === "item.updated" && typeof ev.delta === "string") state.text += ev.delta;
        else state.text = text;
      }
      return true;
    }
    if (
      ev.type === "assistant" ||
      ev.type === "system" ||
      ev.type === "thread.started" ||
      ev.type === "thread.completed" ||
      ev.type === "turn.started" ||
      ev.type === "turn.completed" ||
      ev.type === "item.started"
    ) {
      state.streamJson = true;
      // Grok stream-json / Claude assistant message text blocks
      if (ev.type === "assistant") {
        const msg = isRecord(ev.message) ? ev.message : null;
        const content = msg?.content ?? ev.content;
        if (typeof content === "string" && content) {
          const direct = extractEarlySayFromJsonText(content);
          if (direct) state.say = direct;
        } else if (Array.isArray(content)) {
          const joined = content
            .filter((b): b is Record<string, unknown> => isRecord(b) && b.type === "text" && typeof b.text === "string")
            .map((b) => String(b.text))
            .join("");
          if (joined) {
            const direct = extractEarlySayFromJsonText(joined);
            if (direct) state.say = direct;
          }
        }
      }
      return true;
    }
    if (typeof ev.delta === "string" && ev.delta) {
      state.streamJson = true;
      state.text += ev.delta;
      return true;
    }
  } catch {
    /* ignore partial/non-JSON line */
  }
  return false;
}

/**
 * Incrementally process a new stdout/SSE chunk in O(chunk) time for `PlannerSessionPool` / `spawnBrain`,
 * avoiding O(N^2) full-buffer NDJSON re-parsing on every streaming event.
 */
export function extractEarlySayDelta(state: EarlySayStreamState, chunk: string): string | null {
  if (state.say !== null) return state.say;
  if (!chunk) return null;
  const combined = state.pending + chunk;
  const isNdjson =
    state.streamJson ||
    combined.includes('"stream_event"') ||
    combined.includes('"content_block_delta"') ||
    combined.includes('"assistant"') ||
    combined.includes('"system"') ||
    combined.includes('"structured_output"') ||
    /"(?:thread|turn|item)\.(?:started|updated|completed)"/.test(combined);

  if (isNdjson) {
    const lines = combined.split("\n");
    state.pending = lines.pop() ?? "";
    for (const line of lines) {
      consumeStreamJsonLine(line, state);
      if (state.say !== null) return state.say;
    }
    // Also inspect the trailing line if it already looks like a complete JSON object (no trailing newline).
    const tail = state.pending.trim();
    if (tail.startsWith("{") && tail.endsWith("}")) {
      if (consumeStreamJsonLine(tail, state)) {
        state.pending = "";
        if (state.say !== null) return state.say;
      }
    }
    if (state.text) {
      state.say = extractEarlySayFromJsonText(state.text);
      return state.say;
    }
    return null;
  }

  state.pending = "";
  state.text += combined;
  state.say = extractEarlySayFromJsonText(state.text);
  return state.say;
}

/**
 * Extract the completed top-level `"say"` field from partial JSON or Claude `stream-json`
 * output so live voice calls can pre-warm or start synthesis before the CLI process exits.
 */
export function extractEarlySay(buffer: string): string | null {
  const state = createEarlySayState();
  return extractEarlySayDelta(state, buffer);
}
