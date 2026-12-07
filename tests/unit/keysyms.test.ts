import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DOM_KEY_LOCATION_LEFT,
  DOM_KEY_LOCATION_NUMPAD,
  DOM_KEY_LOCATION_RIGHT,
  fKey,
  KEY,
  keysymForCodePoint,
  keysymForDomKey,
  keysymForKeyEvent,
} from "../../src/shared/keysyms.js";

describe("X11 keysym mapping (src/shared/keysyms.ts)", () => {
  it("keeps core KEY constants identical to companion/js/keysyms.js", async () => {
    const pwaHref = pathToFileURL(path.join(import.meta.dirname, "../../companion/js/keysyms.js")).href;
    const { KEY: PWA_KEY } = (await import(pwaHref)) as { KEY: Record<string, number> };
    expect(KEY.BACKSPACE).toBe(PWA_KEY.BACKSPACE);
    expect(KEY.TAB).toBe(PWA_KEY.TAB);
    expect(KEY.RETURN).toBe(PWA_KEY.RETURN);
    expect(KEY.ESCAPE).toBe(PWA_KEY.ESCAPE);
    expect(KEY.DELETE).toBe(PWA_KEY.DELETE);
    expect(KEY.HOME).toBe(PWA_KEY.HOME);
    expect(KEY.LEFT).toBe(PWA_KEY.LEFT);
    expect(KEY.UP).toBe(PWA_KEY.UP);
    expect(KEY.RIGHT).toBe(PWA_KEY.RIGHT);
    expect(KEY.DOWN).toBe(PWA_KEY.DOWN);
    expect(KEY.PAGE_UP).toBe(PWA_KEY.PAGE_UP);
    expect(KEY.PAGE_DOWN).toBe(PWA_KEY.PAGE_DOWN);
    expect(KEY.END).toBe(PWA_KEY.END);
    expect(KEY.INSERT).toBe(PWA_KEY.INSERT);
    expect(KEY.PRINT).toBe(PWA_KEY.PRINT);
    expect(KEY.SHIFT).toBe(PWA_KEY.SHIFT);
    expect(KEY.CTRL).toBe(PWA_KEY.CTRL);
    expect(KEY.ALT).toBe(PWA_KEY.ALT);
    expect(KEY.SUPER).toBe(PWA_KEY.SUPER);
    expect(KEY.F1).toBe(PWA_KEY.F1);
  });

  it("maps F1..F24 and rejects out-of-range function key numbers", () => {
    expect(fKey(1)).toBe(0xffbe);
    expect(fKey(12)).toBe(0xffc9);
    expect(fKey(13)).toBe(0xffca);
    expect(fKey(24)).toBe(0xffd5);
    expect(fKey(0)).toBe(0);
    expect(fKey(25)).toBe(0);
    expect(fKey(-1)).toBe(0);
    expect(fKey(1.5)).toBe(0);

    for (let n = 1; n <= 24; n += 1) {
      expect(keysymForDomKey(`F${n}`)).toBe(0xffbe + (n - 1));
    }
    expect(keysymForDomKey("F0")).toBeNull();
    expect(keysymForDomKey("F25")).toBeNull();
  });

  it("maps ASCII, Latin-1, BMP/astral Unicode code points, and control characters", () => {
    // ASCII printable
    expect(keysymForCodePoint(0x20)).toBe(0x20);
    expect(keysymForCodePoint("A".charCodeAt(0))).toBe(0x41);
    expect(keysymForCodePoint("z".charCodeAt(0))).toBe(0x7a);
    expect(keysymForCodePoint("~".charCodeAt(0))).toBe(0x7e);

    // Latin-1 (0x00a0..0x00ff)
    expect(keysymForCodePoint(0x00a0)).toBe(0x00a0);
    expect(keysymForCodePoint(0x00e9)).toBe(0x00e9); // é
    expect(keysymForCodePoint(0x00ff)).toBe(0x00ff); // ÿ

    // Unicode >= 0x100 -> 0x01000000 | cp
    expect(keysymForCodePoint(0x0100)).toBe(0x01000100);
    expect(keysymForCodePoint(0x20ac)).toBe(0x010020ac); // €
    expect(keysymForCodePoint(0x3042)).toBe(0x01003042); // あ
    expect(keysymForCodePoint(0x1f680)).toBe(0x0101f680); // 🚀

    // Control characters & out-of-range
    expect(keysymForCodePoint(8)).toBe(KEY.BACKSPACE);
    expect(keysymForCodePoint(9)).toBe(KEY.TAB);
    expect(keysymForCodePoint(10)).toBe(KEY.RETURN);
    expect(keysymForCodePoint(13)).toBe(KEY.RETURN);
    expect(keysymForCodePoint(27)).toBe(KEY.ESCAPE);
    expect(keysymForCodePoint(127)).toBe(KEY.DELETE);
    expect(keysymForCodePoint(0)).toBe(0);
    expect(keysymForCodePoint(0x85)).toBe(0);
    expect(keysymForCodePoint(-1)).toBe(0);
    expect(keysymForCodePoint(0x110000)).toBe(0);
  });

  it("maps named DOM keys, printable characters, and rejects dead/unidentified keys", () => {
    expect(keysymForDomKey("Backspace")).toBe(KEY.BACKSPACE);
    expect(keysymForDomKey("Tab")).toBe(KEY.TAB);
    expect(keysymForDomKey("Enter")).toBe(KEY.RETURN);
    expect(keysymForDomKey("Escape")).toBe(KEY.ESCAPE);
    expect(keysymForDomKey("Esc")).toBe(KEY.ESCAPE);
    expect(keysymForDomKey("Delete")).toBe(KEY.DELETE);
    expect(keysymForDomKey("Home")).toBe(KEY.HOME);
    expect(keysymForDomKey("End")).toBe(KEY.END);
    expect(keysymForDomKey("PageUp")).toBe(KEY.PAGE_UP);
    expect(keysymForDomKey("PageDown")).toBe(KEY.PAGE_DOWN);
    expect(keysymForDomKey("Insert")).toBe(KEY.INSERT);
    expect(keysymForDomKey("ArrowLeft")).toBe(KEY.LEFT);
    expect(keysymForDomKey("ArrowUp")).toBe(KEY.UP);
    expect(keysymForDomKey("ArrowRight")).toBe(KEY.RIGHT);
    expect(keysymForDomKey("ArrowDown")).toBe(KEY.DOWN);
    expect(keysymForDomKey("CapsLock")).toBe(KEY.CAPS_LOCK);
    expect(keysymForDomKey("ContextMenu")).toBe(KEY.MENU);
    expect(keysymForDomKey("PrintScreen")).toBe(KEY.PRINT);
    expect(keysymForDomKey("ScrollLock")).toBe(KEY.SCROLL_LOCK);
    expect(keysymForDomKey("Pause")).toBe(KEY.PAUSE);
    expect(keysymForDomKey("NumLock")).toBe(KEY.NUM_LOCK);
    expect(keysymForDomKey("Spacebar")).toBe(0x20);

    expect(keysymForDomKey("a")).toBe(0x61);
    expect(keysymForDomKey(" ")).toBe(0x20);
    expect(keysymForDomKey("é")).toBe(0x00e9);
    expect(keysymForDomKey("€")).toBe(0x010020ac);
    expect(keysymForDomKey("🚀")).toBe(0x0101f680);

    expect(keysymForDomKey("")).toBeNull();
    expect(keysymForDomKey("\x00")).toBeNull();
    expect(keysymForDomKey("Dead")).toBeNull();
    expect(keysymForDomKey("Unidentified")).toBeNull();
  });

  it("distinguishes left/right modifiers, AltGraph, Numpad keys, and physical code fallbacks", () => {
    // Shift L/R
    expect(keysymForKeyEvent({ key: "Shift", code: "ShiftLeft", location: DOM_KEY_LOCATION_LEFT })).toBe(KEY.SHIFT_L);
    expect(keysymForKeyEvent({ key: "Shift", code: "ShiftRight" })).toBe(KEY.SHIFT_R);
    expect(keysymForKeyEvent({ key: "Shift", location: DOM_KEY_LOCATION_RIGHT })).toBe(KEY.SHIFT_R);

    // Control L/R
    expect(keysymForKeyEvent({ key: "Control", code: "ControlLeft" })).toBe(KEY.CTRL_L);
    expect(keysymForKeyEvent({ key: "Control", code: "ControlRight" })).toBe(KEY.CTRL_R);
    expect(keysymForKeyEvent({ key: "Control", location: DOM_KEY_LOCATION_RIGHT })).toBe(KEY.CTRL_R);

    // Alt L/R & AltGraph
    expect(keysymForKeyEvent({ key: "Alt", code: "AltLeft" })).toBe(KEY.ALT_L);
    expect(keysymForKeyEvent({ key: "Alt", code: "AltRight" })).toBe(KEY.ALT_R);
    expect(keysymForKeyEvent({ key: "AltGraph", code: "AltRight", location: DOM_KEY_LOCATION_RIGHT })).toBe(KEY.ALT_GRAPH);

    // Meta / Super / OS L/R
    expect(keysymForKeyEvent({ key: "Meta", code: "MetaLeft" })).toBe(KEY.SUPER_L);
    expect(keysymForKeyEvent({ key: "Meta", code: "MetaRight" })).toBe(KEY.SUPER_R);
    expect(keysymForKeyEvent({ key: "Super", location: DOM_KEY_LOCATION_RIGHT })).toBe(KEY.SUPER_R);
    expect(keysymForKeyEvent({ key: "OS", code: "OSLeft" })).toBe(KEY.SUPER_L);

    // Numpad digits, operators, and NumLock-off navigation
    expect(keysymForKeyEvent({ key: "0", code: "Numpad0", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_0);
    expect(keysymForKeyEvent({ key: "9", code: "Numpad9", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_9);
    expect(keysymForKeyEvent({ key: "Enter", code: "NumpadEnter", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_ENTER);
    expect(keysymForKeyEvent({ key: "+", code: "NumpadAdd", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_ADD);
    expect(keysymForKeyEvent({ key: "-", code: "NumpadSubtract", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_SUBTRACT);
    expect(keysymForKeyEvent({ key: "*", code: "NumpadMultiply", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_MULTIPLY);
    expect(keysymForKeyEvent({ key: "/", code: "NumpadDivide", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_DIVIDE);
    expect(keysymForKeyEvent({ key: ".", code: "NumpadDecimal", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_DECIMAL);
    expect(keysymForKeyEvent({ key: "=", code: "NumpadEqual", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_EQUAL);
    expect(keysymForKeyEvent({ key: "ArrowLeft", code: "Numpad4", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_LEFT);
    expect(keysymForKeyEvent({ key: "Clear", code: "Numpad5", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_BEGIN);
    expect(keysymForKeyEvent({ key: "Insert", code: "Numpad0", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_INSERT);
    expect(keysymForKeyEvent({ key: "Delete", code: "NumpadDecimal", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_DELETE);
    expect(keysymForKeyEvent({ key: "Unidentified", code: "Numpad5", location: DOM_KEY_LOCATION_NUMPAD })).toBe(KEY.KP_5);

    // Code fallbacks when key is Unidentified
    expect(keysymForKeyEvent({ key: "Unidentified", code: "KeyQ" })).toBe("q".charCodeAt(0));
    expect(keysymForKeyEvent({ key: "Unidentified", code: "Digit4" })).toBe("4".charCodeAt(0));
    expect(keysymForKeyEvent({ key: "Unidentified", code: "F16" })).toBe(KEY.F16);
    expect(keysymForKeyEvent({ key: "Unidentified", code: "ShiftRight" })).toBe(KEY.SHIFT_R);
    expect(keysymForKeyEvent({ key: "Unidentified", code: "NumpadAdd" })).toBe(KEY.KP_ADD);
    expect(keysymForKeyEvent({ key: "Unidentified", code: "UnknownHardwareKey" })).toBeNull();
  });
});
