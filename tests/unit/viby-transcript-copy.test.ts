import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pushOverlay } from "../../src/ui/overlays.js";
import {
  getTranscriptSelection,
  isEditableOrTerminal,
  isInteractiveButton,
  isTopmostSurface,
  isTranscriptCopyKey,
} from "../../src/ui/views/orchestrator/TranscriptCopy.js";

describe("Viby transcript selection and copy helpers", () => {
  it("recognizes standard copy shortcuts without matching unrelated chords", () => {
    expect(isTranscriptCopyKey({ key: "c", ctrlKey: true })).toBe(true);
    expect(isTranscriptCopyKey({ key: "C", ctrlKey: true })).toBe(true);
    expect(isTranscriptCopyKey({ key: "C", ctrlKey: true, shiftKey: true })).toBe(true);
    expect(isTranscriptCopyKey({ key: "c", metaKey: true })).toBe(true);
    expect(isTranscriptCopyKey({ key: "Insert", ctrlKey: true })).toBe(true);

    expect(isTranscriptCopyKey({ key: "c" })).toBe(false);
    expect(isTranscriptCopyKey({ key: "c", altKey: true })).toBe(false);
    expect(isTranscriptCopyKey({ key: "c", ctrlKey: true, altKey: true })).toBe(false);
    expect(isTranscriptCopyKey({ key: "c", metaKey: true, shiftKey: true })).toBe(false);
    expect(isTranscriptCopyKey({ key: "v", ctrlKey: true })).toBe(false);
    expect(isTranscriptCopyKey({ key: "Insert", shiftKey: true })).toBe(false);
  });

  it("extracts multiline and partial selections only when wholly inside the transcript container", () => {
    const insideNode = {} as Node;
    const outsideNode = {} as Node;
    const container = { contains: (node: Node | null) => node === insideNode };

    expect(
      getTranscriptSelection(container, {
        isCollapsed: false,
        rangeCount: 1,
        getRangeAt: () => ({ commonAncestorContainer: insideNode }),
        toString: () => "Line one\nLine two",
      }),
    ).toBe("Line one\nLine two");

    expect(
      getTranscriptSelection(container, {
        isCollapsed: true,
        rangeCount: 1,
        getRangeAt: () => ({ commonAncestorContainer: insideNode }),
        toString: () => "ignored",
      }),
    ).toBe("");

    expect(
      getTranscriptSelection(container, {
        isCollapsed: false,
        rangeCount: 1,
        getRangeAt: () => ({ commonAncestorContainer: outsideNode }),
        toString: () => "outside text",
      }),
    ).toBe("");

    expect(getTranscriptSelection(null, null)).toBe("");
  });

  it("guards editable fields, terminals, and interactive buttons while allowing transcript prose", () => {
    const makeEl = (tagName: string, selectorMatch: string[] = [], contentEditable = false) =>
      Object.assign(Object.create(Element.prototype), {
        tagName,
        isContentEditable: contentEditable,
        closest: (selector: string) =>
          selectorMatch.some((hit) => selector.includes(hit)) ? ({} as Element) : null,
      }) as Element;

    if (typeof Element === "undefined") {
      // Node test environment without DOM globals: verify null/non-element safety.
      expect(isEditableOrTerminal(null)).toBe(false);
      expect(isInteractiveButton(null)).toBe(false);
      return;
    }

    expect(isEditableOrTerminal(makeEl("TEXTAREA"))).toBe(true);
    expect(isEditableOrTerminal(makeEl("INPUT"))).toBe(true);
    expect(isEditableOrTerminal(makeEl("DIV", [".xterm"]))).toBe(true);
    expect(isEditableOrTerminal(makeEl("SPAN"))).toBe(false);

    expect(isInteractiveButton(makeEl("BUTTON", ["button:not(.prose-link)"]))).toBe(true);
    expect(isInteractiveButton(makeEl("SPAN"))).toBe(false);
  });

  it("checks whether the transcript container belongs to the topmost overlay surface", () => {
    const inside = {} as HTMLElement;
    const bar = { contains: (node: Node | null) => node === inside } as unknown as HTMLElement;
    const modal = { contains: () => false } as unknown as HTMLElement;

    expect(isTopmostSurface(inside)).toBe(true);

    const popBar = pushOverlay({ close: () => undefined, node: () => bar, trap: true });
    try {
      expect(isTopmostSurface(inside)).toBe(true);
      const popModal = pushOverlay({ close: () => undefined, node: () => modal, trap: true });
      try {
        expect(isTopmostSurface(inside)).toBe(false);
      } finally {
        popModal();
      }
      expect(isTopmostSurface(inside)).toBe(true);
    } finally {
      popBar();
    }
  });

  it("enables user-select: text on .orch-turns while keeping buttons and chrome non-selectable", () => {
    const css = fs.readFileSync(path.resolve(import.meta.dirname, "../../src/ui/styles/orchestrator.css"), "utf8");
    expect(css).toMatch(/\.orch-turns\s*\{[\s\S]*?user-select:\s*text;/);
    expect(css).toMatch(/\.orch-turns\s*:is\([\s\S]*?button:not\(\.prose-link\)[\s\S]*?\.reaction-row[\s\S]*?\)\s*\{\s*user-select:\s*none;/);
    expect(css).toContain(".popover.viby-context-menu");
  });
});
