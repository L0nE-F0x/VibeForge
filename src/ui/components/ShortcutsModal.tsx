import { Keyboard } from "lucide-react";
import type { DictateButton } from "../../shared/dictation.js";
import { useSettings } from "../api.js";
import { useT, type Key } from "../i18n/index.js";
import { shortcutSheet } from "../shortcuts.js";
import { Modal } from "./ui.js";

interface ShortcutRow {
  /** Keys joined with "+", shown as keycaps. */
  keys?: string;
  /** A mouse gesture, shown as words. */
  gesture?: Key;
  /** One of the desk's lights, drawn as it appears. */
  mark?: "waiting" | "working" | "done" | "badge";
  text: Key;
}

const BUTTON_NAMES: Record<Exclude<DictateButton, "off">, Key> = {
  back: "shortcuts.button.back",
  forward: "shortcuts.button.forward",
  middle: "shortcuts.button.middle",
};

/**
 * Every key and gesture comes from the one list the app's key handlers read (shortcuts.ts), with
 * the keys and the mouse button Settings → Voice picked; only the legend of the desk's lights is
 * the sheet's own.
 */
function sheetSections(button: DictateButton): Array<{ group: Key; rows: ShortcutRow[] }> {
  const sections: Array<{ group: Key; rows: ShortcutRow[] }> = shortcutSheet().map((section) => ({
    group: section.group,
    rows: section.rows.flatMap((row): ShortcutRow[] => {
      // A side button that dictates no longer goes back or forward: the other one still does.
      if (row.id === "app.sideButtons" && (button === "back" || button === "forward")) {
        return [button === "back" ? { gesture: BUTTON_NAMES.forward, text: "shortcuts.forward" } : { gesture: BUTTON_NAMES.back, text: "shortcuts.back" }];
      }
      if (row.id === "voice.dictate" && button !== "off") return [row, { gesture: BUTTON_NAMES[button], text: "shortcuts.dictateMouse" }];
      return [row];
    }),
  }));
  return [...sections, LEGEND];
}

const LEGEND: { group: Key; rows: ShortcutRow[] } = {
  group: "shortcuts.marks",
  rows: [
    { mark: "waiting", text: "ws.waiting" },
    { mark: "working", text: "ws.working" },
    { mark: "done", text: "ws.done" },
    { mark: "badge", text: "shortcuts.markBadge" },
  ],
};

export function ShortcutsModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const SHORTCUTS = sheetSections(useSettings().data?.voice.mouseButton ?? "off");
  return (
    <Modal title={t("shortcuts.title")} icon={Keyboard} onClose={onClose} wide>
      <div className="shortcut-grid">
        {SHORTCUTS.map((section) => (
          <section key={section.group}>
            <div className="list-label">{t(section.group)}</div>
            {section.rows.map((row) => (
              <div key={row.text} className="shortcut-row">
                <span className="grow">{t(row.text)}</span>
                <span className="tour-caps">
                  {row.mark === "badge" ? (
                    <span className="legend-badge">2</span>
                  ) : row.mark ? (
                    <span className={`ws-state ${row.mark}`} aria-hidden />
                  ) : row.gesture ? (
                    <span className="faint">{t(row.gesture)}</span>
                  ) : (
                    row.keys?.split(/\+(?!$)/).map((key) => <kbd key={key}>{key}</kbd>)
                  )}
                </span>
              </div>
            ))}
          </section>
        ))}
      </div>
    </Modal>
  );
}
