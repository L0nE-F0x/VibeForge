import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Button, Field, Input, Menu, Segmented, Select, TextArea, Toggle, splitHint, type FieldControl } from "../../src/ui/components/ui.js";
import { addToast, MAX_TOASTS, type Toast, toastTime } from "../../src/ui/state.js";
import { VibySprite } from "../../src/ui/components/Pixel.js";

/** A control of a view's own that hands an id on to its <select>, as EngineSelect does. */
function Picker({ id }: { id?: string }) {
  return <select id={id} />;
}
(Picker as FieldControl).fieldName = "id";

describe("UI primitives", () => {
  it("associates Field label htmlFor with child Input, Select, and TextArea controls", () => {
    const htmlInput = renderToStaticMarkup(
      <Field label="API endpoint">
        <Input defaultValue="http://localhost" />
      </Field>,
    );
    const idMatch = /<label[^>]*for="([^"]+)"/.exec(htmlInput);
    expect(idMatch).not.toBeNull();
    expect(htmlInput).toMatch(new RegExp(`<input[^>]* id="${idMatch?.[1]}"`));

    const htmlExplicit = renderToStaticMarkup(
      <Field label="Branch">
        <Select id="custom-branch">
          <option value="main">main</option>
        </Select>
      </Field>,
    );
    expect(htmlExplicit).toContain('<label class="field-label" for="custom-branch">Branch</label>');
    expect(htmlExplicit).toMatch(/<select[^>]* id="custom-branch"/);

    const htmlTextArea = renderToStaticMarkup(
      <Field label="Brief">
        <TextArea defaultValue="Write tests" />
      </Field>,
    );
    const taMatch = /<label[^>]*for="([^"]+)"/.exec(htmlTextArea);
    expect(taMatch).not.toBeNull();
    expect(htmlTextArea).toMatch(new RegExp(`<textarea[^>]* id="${taMatch?.[1]}"`));

    const htmlComposite = renderToStaticMarkup(
      <Field label="Group">
        <div>custom content</div>
      </Field>,
    );
    expect(htmlComposite).toContain('<span class="field-label">Group</span>');
  });

  // Audit L-40: every Settings, Agents and Remote control has a name a screen reader says.
  it("names a Toggle, a Segmented choice and a marked custom control from their Field's label", () => {
    const toggle = renderToStaticMarkup(
      <Field label="Read replies aloud">
        <Toggle checked onChange={() => undefined} />
      </Field>,
    );
    const labelId = /<span class="field-label" id="([^"]+)">Read replies aloud<\/span>/.exec(toggle)?.[1];
    expect(labelId).toBeTruthy();
    expect(toggle).toMatch(new RegExp(`<input type="checkbox"[^>]* aria-labelledby="${labelId}"`));

    const segmented = renderToStaticMarkup(
      <Field label="Theme">
        <Segmented value="dark" options={[{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} onChange={() => undefined} />
      </Field>,
    );
    const groupId = /<span class="field-label" id="([^"]+)">Theme<\/span>/.exec(segmented)?.[1];
    expect(segmented).toMatch(new RegExp(`role="group" aria-labelledby="${groupId}"`));

    // Its own name wins over the label.
    const own = renderToStaticMarkup(
      <Field label="Allow">
        <Toggle checked={false} onChange={() => undefined} aria-label="Skill one" />
      </Field>,
    );
    expect(own).toContain('aria-label="Skill one"');
    expect(own).not.toContain("aria-labelledby");

    // A control of a view's own (a CLI picker) marked as taking an id gets the label's for/id pair.
    const picker = renderToStaticMarkup(
      <Field label="CLI">
        <Picker />
      </Field>,
    );
    const forId = /<label[^>]*for="([^"]+)"/.exec(picker)?.[1];
    expect(forId).toBeTruthy();
    expect(picker).toContain(`<select id="${forId}">`);
  });

  // Audit L-42: a burst of plain notes never pushes an Undo or a problem to report off the stack.
  it("drops the least important oldest toast past the limit, and keeps problems and Undo longer", () => {
    const toast = (id: number, extra: Partial<Toast> = {}): Toast => ({ id, kind: "success", title: `t${id}`, ...extra });
    let list: Toast[] = [toast(1, { action: { label: "Undo", run: () => undefined } }), toast(2, { kind: "error" })];
    for (let id = 3; id <= 9; id++) list = addToast(list, toast(id));
    expect(list).toHaveLength(MAX_TOASTS);
    expect(list.map((item) => item.id)).toEqual([1, 2, 7, 8, 9]);
    list = addToast(list, toast(10, { stay: true }));
    list = addToast(list, toast(11));
    list = addToast(list, toast(12));
    expect(list.map((item) => item.id)).toEqual([1, 2, 10, 11, 12]);
    expect(toastTime("success", undefined)).toBe(4500);
    expect(toastTime("error", undefined)).toBe(9000);
    expect(toastTime("info", { label: "Undo", run: () => undefined })).toBe(9000);
    expect(toastTime("error", undefined, { stay: true })).toBeNull();
  });

  it("splits long hints past the threshold across Western and CJK punctuation", () => {
    expect(splitHint("Short hint.")).toBeNull();

    const western = "This sets the default folder for newly created repositories in VibeForge. Additional helper text explains fallback behavior in full detail.";
    const w = splitHint(western);
    expect(w).toEqual({
      first: "This sets the default folder for newly created repositories in VibeForge.",
      rest: "Additional helper text explains fallback behavior in full detail.",
    });

    const cjk = "この設定は新しいワークスペースを作成する既定の場所を指定します。詳細なフォールバック挙動については追加の説明を参照してください。追加の長文テキストをここに続けます。";
    const c = splitHint(cjk, 60);
    expect(c).toEqual({
      first: "この設定は新しいワークスペースを作成する既定の場所を指定します。",
      rest: "詳細なフォールバック挙動については追加の説明を参照してください。追加の長文テキストをここに続けます。",
    });

    const fieldHtml = renderToStaticMarkup(
      <Field label="Path" hint={western}>
        <Input />
      </Field>,
    );
    expect(fieldHtml).toContain("This sets the default folder for newly created repositories in VibeForge.");
    expect(fieldHtml).toContain('class="hint-more"');
    expect(fieldHtml).toContain('aria-label="Additional helper text explains fallback behavior in full detail."');
  });

  it("renders Button accessibility attributes for icon-only, busy, and pressed states", () => {
    const iconOnly = renderToStaticMarkup(<Button tip="Close drawer" />);
    expect(iconOnly).toContain('aria-label="Close drawer"');
    expect(iconOnly).toContain('class="btn icon"');

    const busyBtn = renderToStaticMarkup(
      <Button variant="primary" busy pressed>
        Save
      </Button>,
    );
    expect(busyBtn).toContain("disabled");
    expect(busyBtn).toContain('aria-pressed="true"');
    expect(busyBtn).toContain('class="btn primary"');
  });

  it("renders VibySprite SVG cleanly in SSR with label or aria-hidden fallback", () => {
    const labeled = renderToStaticMarkup(<VibySprite mood="speaking" size={32} animated={false} label="Viby assistant" />);
    expect(labeled).toContain("<svg");
    expect(labeled).toContain('role="img"');
    expect(labeled).toContain('aria-label="Viby assistant"');
    expect(labeled).toContain('class="viby-sprite mood-speaking"');

    const decorative = renderToStaticMarkup(<VibySprite mood="idle" animated={false} />);
    expect(decorative).toContain('aria-hidden="true"');
    expect(decorative).not.toContain('role="img"');
  });

  it("renders disabled Menu items with an explanatory note", () => {
    const html = renderToStaticMarkup(
      <Menu
        onClose={() => undefined}
        items={[
          { label: "Open folder", onSelect: () => undefined },
          "sep",
          { label: "Put files back as before this run", disabled: true, note: "Available once this run finishes.", onSelect: () => undefined },
        ]}
      />,
    );
    expect(html).toContain("Put files back as before this run");
    expect(html).toContain('class="menu-note"');
    expect(html).toContain("Available once this run finishes.");
    expect(html).toContain("disabled");
  });
});
