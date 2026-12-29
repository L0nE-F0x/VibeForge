import { File, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Workspace, WorkspaceFileHit } from "../../../shared/api.js";
import { call } from "../../api.js";
import { Input, Modal } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";

/**
 * Fast fuzzy workspace file finder (`code.quickFile`): Enter opens the selected file in Code's
 * Viewer, Shift+Enter inserts its path into the focused terminal, and Escape closes.
 */
export function QuickFileModal({
  workspace,
  onClose,
  onOpenFile,
  onInsertPath,
}: {
  workspace: Workspace;
  onClose: () => void;
  onOpenFile: (path: string) => void;
  onInsertPath: (path: string) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<WorkspaceFileHit[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  useEffect(() => {
    const mine = ++seqRef.current;
    const timer = window.setTimeout(() => {
      void call("files.search", workspace.path, query, 60)
        .then((list) => {
          if (mine !== seqRef.current) return;
          setHits(list);
          setSelected(0);
          setLoading(false);
        })
        .catch(() => {
          if (mine !== seqRef.current) return;
          setHits([]);
          setLoading(false);
        });
    }, query ? 40 : 0);
    return () => window.clearTimeout(timer);
  }, [workspace.path, query]);

  const choose = (hit: WorkspaceFileHit | undefined, insert: boolean) => {
    if (!hit) return;
    onClose();
    if (insert) onInsertPath(hit.path);
    else onOpenFile(hit.path);
  };

  return (
    <Modal title={t("quickFile.title", { name: workspace.name })} onClose={onClose} wide>
      <div className="vstack quick-file-modal" data-testid="quick-file-modal" style={{ gap: 10 }}>
        <div className="hstack" style={{ gap: 8 }}>
          <Search size={14} className="faint" />
          <Input
            ref={inputRef}
            value={query}
            placeholder={t("quickFile.placeholder")}
            aria-label={t("quickFile.placeholder")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setSelected((cur) => (hits.length ? (cur + 1) % hits.length : 0));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setSelected((cur) => (hits.length ? (cur - 1 + hits.length) % hits.length : 0));
              } else if (event.key === "Enter") {
                event.preventDefault();
                choose(hits[selected], event.shiftKey);
              }
            }}
          />
        </div>

        <div className="quick-file-list" role="listbox" aria-label={t("quickFile.results")}>
          {loading && !hits.length ? (
            <div className="faint" style={{ padding: 12, fontSize: "var(--fs-sm)" }}>
              {t("common.loading")}
            </div>
          ) : hits.length === 0 ? (
            <div className="faint" style={{ padding: 12, fontSize: "var(--fs-sm)" }}>
              {t("quickFile.empty")}
            </div>
          ) : (
            hits.map((hit, idx) => (
              <button
                key={hit.path}
                type="button"
                role="option"
                aria-selected={idx === selected}
                className={`quick-file-row${idx === selected ? " is-selected" : ""}`}
                onMouseEnter={() => setSelected(idx)}
                onClick={(event) => choose(hit, event.shiftKey)}
              >
                <File size={13} className="faint" style={{ flex: "none" }} />
                <span className="quick-file-name truncate">{hit.name}</span>
                <span className="quick-file-rel faint mono truncate">{hit.relPath}</span>
              </button>
            ))
          )}
        </div>

        <div className="faint" style={{ fontSize: "var(--fs-xs)" }}>
          {t("quickFile.hint")}
        </div>
      </div>
    </Modal>
  );
}
