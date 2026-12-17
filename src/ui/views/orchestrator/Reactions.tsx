import { X } from "lucide-react";
import { useEffect, useState } from "react";
import type { OrchestratorTurn } from "../../../shared/api.js";
import { REACTION_EMOJI, REACTION_NOTE_LIMIT, REACTIONS, WANTS_NOTE, type ReactionRecord, type VibyReaction } from "../../../shared/reactions.js";
import { call, on } from "../../api.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Input } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { useAction } from "../../state.js";

/**
 * What the person thought of one of Viby's answers: a click sets it, another takes it back. After
 * one that says it went wrong, they can say what they want instead. Viby's next answers are told.
 */
export function ReactionRow({ turn }: { turn: OrchestratorTurn }) {
  const t = useT();
  const [asking, setAsking] = useState(false);
  const [noted, setNoted] = useState(false);
  const [note, setNote] = useState("");
  const [react] = useAction(async (reaction: VibyReaction | null, words?: string) => {
    await call("orchestrator.react", turn.id, reaction, words);
    if (words) {
      setAsking(false);
      setNoted(true);
      setNote("");
    }
  }, t("reaction.failed"));
  const pick = (reaction: VibyReaction) => {
    const next = turn.reaction === reaction ? null : reaction;
    setNoted(false);
    setAsking(next !== null && WANTS_NOTE.includes(next));
    void react(next);
  };
  return (
    <div className={`reactions${turn.reaction ? " reacted" : ""}`}>
      <div className="reaction-row" role="group" aria-label={t("reaction.label")}>
        {REACTIONS.map((reaction) => (
          <button
            key={reaction}
            type="button"
            className="reaction"
            aria-pressed={turn.reaction === reaction}
            aria-label={t(`reaction.${reaction}`)}
            {...tipProps(t(`reaction.${reaction}`))}
            onClick={() => pick(reaction)}
          >
            <span aria-hidden>{REACTION_EMOJI[reaction]}</span>
          </button>
        ))}
        {noted && <span className="small faint">{t("reaction.noted")}</span>}
      </div>
      {asking && turn.reaction && (
        <form
          className="hstack reaction-note"
          onSubmit={(event) => {
            event.preventDefault();
            if (note.trim() && turn.reaction) void react(turn.reaction, note.trim());
          }}
        >
          <Input value={note} onChange={(event) => setNote(event.target.value)} placeholder={t("reaction.ask")} aria-label={t("reaction.ask")} maxLength={REACTION_NOTE_LIMIT} />
          <Button size="sm" type="submit" disabled={!note.trim()}>
            {t("common.save")}
          </Button>
          <Button size="sm" variant="ghost" icon={X} tip={t("common.close")} onClick={() => setAsking(false)} />
        </form>
      )}
    </div>
  );
}

/** In Viby's memory sheet: every reaction it learns from, each one the person can take back. */
export function LearnedReactions() {
  const t = useT();
  const [records, setRecords] = useState<ReactionRecord[] | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      void call("orchestrator.reactions")
        .then((list) => alive && setRecords(list))
        .catch(() => alive && setRecords([]));
    load();
    const off = on("changed", (topics) => topics.includes("orchestrator") && load());
    return () => {
      alive = false;
      off();
    };
  }, []);
  const [forget] = useAction(async (turnId: string) => call("orchestrator.forgetReaction", turnId), t("reaction.failed"));
  if (!records) return null;
  return (
    <div className="vstack" style={{ gap: 6 }}>
      <strong>{t("reaction.learned")}</strong>
      <p className="small faint">{records.length ? t("reaction.learnedHint") : t("reaction.none")}</p>
      {records.length > 0 && (
        <ul className="learned-list">
          {records.map((item) => (
            <li key={item.turnId}>
              <span role="img" aria-label={t(`reaction.${item.reaction}`)}>
                {REACTION_EMOJI[item.reaction]}
              </span>
              <span className="vstack grow" style={{ gap: 1, minWidth: 0 }}>
                {item.note && <span>{item.note}</span>}
                <span className={item.note ? "small faint truncate" : "truncate"}>{item.asked || item.said || item.did?.join(", ") || t("reaction.anAnswer")}</span>
              </span>
              <Button size="sm" variant="ghost" icon={X} tip={t("reaction.forget")} onClick={() => void forget(item.turnId)} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
