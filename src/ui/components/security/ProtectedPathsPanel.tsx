import { FolderLock, Plus, RotateCcw, ShieldAlert, X } from "lucide-react";
import { useState, type FormEvent } from "react";
import { DEFAULT_PROTECTED_PATHS, normalizeProtectedPathList } from "../../../shared/security.js";
import { useT } from "../../i18n/index.js";
import { useShownPath } from "../../privacy.js";
import { Button, Input, Notice } from "../ui.js";

export function ProtectedPathsPanel({
  paths,
  onChange,
}: {
  paths: readonly string[];
  onChange: (next: string[]) => Promise<unknown>;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  // Streamer Mode: a path someone added can name a project or a client, so it is masked; the
  // built-in ones (keys, .env files) say nothing about the person and stay readable.
  const shownPath = useShownPath();
  const shown = (item: string) => ((DEFAULT_PROTECTED_PATHS as readonly string[]).includes(item) ? item : shownPath(item));

  const add = (event: FormEvent) => {
    event.preventDefault();
    const clean = draft.trim().replace(/\\/g, "/");
    if (!clean) return;
    const next = normalizeProtectedPathList([...paths, clean], []);
    setDraft("");
    void onChange(next);
  };

  const remove = (target: string) => {
    void onChange(paths.filter((item) => item !== target));
  };

  const isDefault =
    paths.length === DEFAULT_PROTECTED_PATHS.length &&
    paths.every((item, index) => item === DEFAULT_PROTECTED_PATHS[index]);

  return (
    <div className="card vstack security-subcard" style={{ gap: 12 }}>
      <div className="hstack wrap" style={{ gap: 8 }}>
        <FolderLock size={15} className="accent-text" />
        <h3 className="grow">{t("security.paths.title")}</h3>
        <Button
          size="sm"
          variant="ghost"
          icon={RotateCcw}
          disabled={isDefault}
          onClick={() => void onChange([...DEFAULT_PROTECTED_PATHS])}
        >
          {t("security.paths.reset")}
        </Button>
      </div>
      <p className="faint" style={{ margin: 0, fontSize: "var(--fs-sm)" }}>
        {t("security.paths.lead")}
      </p>

      <form className="hstack" style={{ gap: 6 }} onSubmit={add}>
        <Input
          className="mono grow"
          value={draft}
          placeholder={t("security.paths.placeholder")}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Button type="submit" size="sm" icon={Plus} disabled={!draft.trim()}>
          {t("security.paths.add")}
        </Button>
      </form>

      {paths.length === 0 ? (
        <span className="faint" style={{ fontSize: "var(--fs-sm)" }}>
          {t("security.paths.empty")}
        </span>
      ) : (
        <div className="security-path-list">
          {paths.map((item) => (
            <span key={item} className="security-path-chip mono">
              <span>{shown(item)}</span>
              <button
                type="button"
                className="security-path-remove"
                aria-label={t("security.paths.remove", { path: shown(item) })}
                onClick={() => remove(item)}
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      )}

      <Notice tone="warn" icon={ShieldAlert}>
        {t("security.paths.honestNote")}
      </Notice>
    </div>
  );
}
