import { useEffect, useState } from "react";
import type { Engine } from "../shared/api.js";
import type { PlannerModel } from "../shared/launch-options.js";
import { brainKind } from "../shared/orchestrator.js";
import { call } from "./api.js";

/** Only Codex needs its local catalog before the model menu opens (for the adjacent effort menu).
 * Other planners may contact a service, so wait for the person to open the model picker. */
export function usePlannerModels(engine: Engine | undefined, open: boolean) {
  const id = engine?.id;
  const codex = engine && brainKind(engine) === "codex";
  const [result, setResult] = useState<{ id: string; models: PlannerModel[] }>();
  useEffect(() => {
    if (!id || (!open && !codex)) {
      setResult(undefined);
      return;
    }
    let cancelled = false;
    void call("orchestrator.models", id).catch(() => []).then((models) => {
      if (!cancelled) setResult({ id, models });
    });
    return () => { cancelled = true; };
  }, [id, codex, open]);
  const loaded = result && result.id === id ? result.models : null;
  return { models: loaded ?? [], loading: Boolean(id && (open || codex) && !loaded) };
}
