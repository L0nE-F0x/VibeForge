import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TalkState } from "../../src/shared/api.js";
import { APP_OFF_LIMITS_SELECTOR } from "../../src/shared/computer-use.js";
import { HOLDS, type MessageView } from "../../src/shared/inbox.js";
import { TalkChip, WaitingChip, WaitingMessages } from "../../src/ui/components/TalkMenu.js";
import { translate, translateCount, type Translator } from "../../src/ui/i18n/index.js";
import { StaticPrivacyProvider } from "../../src/ui/privacy.js";
import { ToastProvider } from "../../src/ui/state.js";
import { messageHold, messageRoute, talkText } from "../../src/ui/talk-text.js";

/** The live sessions a chip finds its own in. */
const live = vi.hoisted(() => ({ data: [] as Array<{ ptyId: string; talk: unknown }> }));
vi.mock("../../src/ui/api.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../src/ui/api.js")>()), useLive: () => live }));

const t = Object.assign((key: Parameters<Translator>[0], vars?: Parameters<Translator>[1]) => translate("en", key, vars), {
  language: "en" as const,
  count: (base: Parameters<Translator["count"]>[0], n: number, vars?: Parameters<Translator["count"]>[2]) => translateCount("en", base, n, vars),
}) as Translator;

const message = (patch: Partial<MessageView> = {}): MessageView => ({
  id: "m1", kind: "question", state: "waiting", hold: "busy", from: "Beta", to: "Alpha", fromPty: "b", toPty: "a", person: false, at: Date.now() - 180_000, began: "Which port does the server use?", ...patch,
});
const talk = (patch: Partial<TalkState> = {}): TalkState => ({ with: [], messages: 0, max: 8, waiting: [], held: false, review: null, reportsTo: null, toStart: [], ...patch });

/** Whether Viby's computer use leaves the tag with `mark` in it alone: it, or one around it, is a match for that selector, as `closest` finds it in the window. */
function offLimits(html: string, mark: string): boolean {
  const matches = (tag: string) =>
    APP_OFF_LIMITS_SELECTOR.split(", ").some((part) =>
      part.startsWith(".") ? new RegExp(` class="([^"]* )?${part.slice(1)}[ "]`).test(tag) : tag.includes(` ${part.slice(1, -1)}${part.includes("=") ? "" : "="}`),
    );
  const around: string[] = [];
  for (const [tag] of html.matchAll(/<[^>]+>/g)) {
    if (tag.startsWith("</")) around.pop();
    else around.push(tag);
    if (tag.includes(mark)) return around.some(matches);
  }
  throw new Error(`No tag has ${mark}`);
}

describe("the chip on a CLI's title bar", () => {
  it("says who a CLI talks with, and how many messages wait", () => {
    const traded = { with: ["Beta", "Notes"], messages: 3 };
    expect(talkText(t, talk(traded))).toBe("Beta, Notes · 3/8");
    expect(talkText(t, talk({ ...traded, waiting: [message()] }))).toBe("Beta, Notes · 3/8 · 1 message waits");
    expect(talkText(t, talk({ reportsTo: "Beta", waiting: [message(), message({ id: "m2", hold: "away" })] }))).toBe("Reports to Beta · 2 messages wait");
    const review = { role: "author", other: "Beta", phase: "reviewer", round: 1, rounds: 2 } as const;
    expect(talkText(t, talk({ ...traded, review }))).toBe("Beta is reviewing · round 1 of 2");
  });

  it("counts on without a limit, and never says that one is reached", () => {
    const traded = { with: ["Beta"], messages: 73, max: "unlimited" } as const;
    expect(talkText(t, talk({ ...traded, with: ["Beta"] }))).toBe("Beta · 73/∞");
    expect(talkText(t, talk({ ...traded, with: ["Beta"], held: true, waiting: [message({ hold: "introduce" })] }))).toBe("1 message waits for you");
  });

  it("puts what waits for you first, and says when the limit is why", () => {
    const traded = { with: ["Beta"], messages: 8, held: true };
    expect(talkText(t, talk({ ...traded, waiting: [message({ hold: "limit" }), message({ id: "m2" })] }))).toBe("1 message waits for you · 8/8");
    expect(talkText(t, talk({ held: true, waiting: [message({ hold: "introduce" }), message({ id: "m2", hold: "introduce" })] }))).toBe("2 messages wait for you");
  });

  it("has words for a CLI that only owes an answer, and none for one with only tasks to start", () => {
    expect(talkText(t, talk())).toBe("Answer expected");
    expect(talkText(t, talk({ toStart: [{ taskId: "t1", title: "Fix the lamp", agent: "Fixer" }] }))).toBeNull();
  });

  it("is a button only while messages wait, and outside Code only there at all then", () => {
    const chip = (state: TalkState | null) => renderToStaticMarkup(<TalkChip ptyId="a" talk={state} focusBack={() => undefined} />);
    const outside = (state: TalkState | null) => {
      live.data = [{ ptyId: "b", talk: waits }, { ptyId: "a", talk: state }];
      return renderToStaticMarkup(<WaitingChip ptyId="a" focusBack={() => undefined} />);
    };
    const [trading, waits] = [talk({ with: ["Beta"], messages: 1 }), talk({ held: true, waiting: [message({ hold: "limit" })] })];
    const opens = '<button type="button" class="chip accent" aria-expanded="false"';
    expect(chip(trading)).toContain('<span class="chip accent"');
    expect(chip(trading)).not.toContain(opens);
    expect(chip(waits)).toContain(opens);
    expect(chip(waits)).toContain('<span class="pane-talk is-held">');
    // Stop stays beside it either way.
    for (const html of [chip(trading), chip(waits)]) expect(html).toContain('aria-label="Stop messages to and from this CLI until you type in it"');
    expect(chip(null)).toBe("");
    expect(outside(null)).toBe("");
    expect(outside(trading)).toBe("");
    expect(outside(waits)).toContain(opens);
  });

  it("keeps Stop, which drops what waits for good, from Viby's computer use", () => {
    const html = renderToStaticMarkup(<TalkChip ptyId="a" talk={talk({ held: true, waiting: [message({ hold: "limit" })] })} focusBack={() => undefined} />);
    expect(offLimits(html, 'class="pane-talk-stop"')).toBe(true);
    // The chip only shows the list.
    expect(offLimits(html, 'aria-expanded="false"')).toBe(false);
  });
});

describe("the messages that wait", () => {
  it("names both ends, you and a terminal outside VibeForge included", () => {
    expect(messageRoute(t, message())).toBe("Beta → Alpha");
    expect(messageRoute(t, message({ from: null, person: true }))).toBe("You → Alpha");
    expect(messageRoute(t, message({ from: null }))).toBe("A terminal outside VibeForge → Alpha");
  });

  it("says for each what it waits for", () => {
    const said = HOLDS.map((hold) => messageHold(t, message({ hold }), 8));
    expect(new Set(said).size).toBe(HOLDS.length);
    for (const text of said) expect(text).not.toMatch(/[{}]/);
    expect(messageHold(t, message({ hold: "limit" }), 8)).toBe("These two have sent each other 8 messages, so this one waits for you. Send starts their count again.");
    // On its way in it waits for nothing any more.
    expect(messageHold(t, message({ hold: null, state: "typing" }), 8)).toBe("The message goes into Alpha's prompt in a moment.");
  });

  const row = (patch: Partial<MessageView>, streaming = false) =>
    renderToStaticMarkup(
      <ToastProvider>
        <StaticPrivacyProvider active={streaming}>
          <WaitingMessages messages={[message(patch)]} max={8} />
        </StaticPrivacyProvider>
      </ToastProvider>,
    );
  const button = (html: string, does: string) => new RegExp(`<button[^>]* class="([^"]*)" data-does="${does}"`).exec(html)?.[1];

  it("offers Send and Withdraw, with Send standing out when the message waits for you", () => {
    expect(button(row({ hold: "limit" }), "send")).toBe("btn primary sm");
    expect(button(row({ hold: "introduce" }), "send")).toBe("btn primary sm");
    expect(button(row({ hold: "busy" }), "send")).toBe("btn sm");
    expect(button(row({ hold: "busy" }), "withdraw")).toBe("btn ghost sm");
    expect(row({})).toContain("3 min ago");
    expect(row({})).toContain('data-tip="Which port does the server use?"');
  });

  it("offers neither while a message goes in, and no Send where nothing can go in yet or after you pressed it", () => {
    const typing = row({ state: "typing", hold: null });
    expect(button(typing, "send") ?? button(typing, "withdraw")).toBeUndefined();
    const away = row({ hold: "away", toPty: null });
    expect(button(away, "send")).toBeUndefined();
    expect(button(away, "withdraw")).toBe("btn ghost sm");
    // You pressed Send, and its CLI has a question open: once is enough.
    const sent = row({ hold: "prompt", now: true });
    expect(button(sent, "send")).toBeUndefined();
    expect(button(sent, "withdraw")).toBe("btn ghost sm");
  });

  it("shows all that one says which waits for you, and how each other one begins", () => {
    const text = `Which port does the server use?\n\n  The tests ${"need it, ".repeat(300)}and so do I.`;
    const asked = row({ hold: "introduce", text });
    expect(asked).toContain(`>${text}</div>`);
    expect(asked).not.toContain('class="truncate"');
    expect(asked).not.toContain("The rest is in");
    const busy = row({ hold: "busy" });
    expect(busy).toMatch(/<div class="truncate"[^>]*>Which port does the server use\?<\/div>/);
    expect(busy).not.toContain("pane-message-text");
  });

  it("says where the rest of a very long one is", () => {
    expect(row({ hold: "limit", text: "Which port", savedAt: "/tmp/vibeforge/messages/m1.md" })).toContain(">The rest is in /tmp/vibeforge/messages/m1.md.</div>");
  });

  it("masks both in Streamer Mode", () => {
    const html = row({ hold: "limit", began: "Ask 192.168.1.20", text: "Ask 192.168.1.20 for /home/kim/shop", savedAt: "/home/kim/.local/share/m1.md" }, true);
    expect(html).toContain(">Ask •••.•••.•••.••• for /home/••••/shop</div>");
    expect(html).not.toMatch(/192\.168|kim|m1\.md/);
  });

  it("asks you about your own words from before a restart, which have no sender", () => {
    const mine = { hold: "restart", from: null, fromPty: null, person: true, text: "Run the tests again." } as const;
    expect(talkText(t, talk({ held: true, waiting: [message(mine)] }))).toBe("1 message waits for you");
    const html = row(mine);
    expect(html).toContain('role="group" aria-label="You → Alpha"');
    expect(html).toContain(">Run the tests again.</div>");
    expect(html).toContain(">You wrote this before VibeForge was closed, so it waits for you. Send it if it still holds, or take it back.</div>");
    expect(button(html, "send")).toBe("btn primary sm");
    expect(button(html, "withdraw")).toBe("btn ghost sm");
  });

  it("is off-limits to Viby's computer use: you decide what a CLI is told", () => {
    const html = row({ hold: "introduce", text: "Which port?" });
    for (const does of ["send", "withdraw", "read"]) expect(offLimits(html, `data-does="${does}"`)).toBe(true);
  });
});
