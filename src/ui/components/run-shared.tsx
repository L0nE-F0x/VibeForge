import { memo } from "react";
import type { RunView } from "../../shared/api.js";
import type { Key } from "../i18n/index.js";
import { DiffReview } from "./DiffReviewLazy.js";

// Lightweight run-related constants and compact diff wrapper kept separate from RunDetail.tsx so
// Home and SyncDialog never pull the full 750-line RunDetail view into the initial entry bundle.

export const ORIGIN_KEY: Record<RunView["origin"], Key> = {
  "agent-chat": "origin.agent-chat",
  routine: "origin.routine",
  task: "origin.task",
  code: "origin.code",
  chat: "origin.chat",
};

/** Compact syntax-coloured diff view (used for conflict diffs in dialogs). */
export const DiffView = memo(function DiffView({ text }: { text: string }) {
  return <DiffReview text={text} compact />;
});
