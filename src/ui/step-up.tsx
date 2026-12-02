import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import type { StepUpAction } from "../shared/api.js";
import { useSettings } from "./api.js";

export interface StepUpRequest {
  action: StepUpAction;
  resolve: (confirmed: boolean) => void;
}

interface StepUpController {
  request: StepUpRequest | null;
  /** Prompt for Step-Up Auth when `lockEnabled && stepUpAuth` are active; otherwise resolves true immediately. */
  confirmStepUp: (action: StepUpAction) => Promise<boolean>;
  /** Run `run` only after Step-Up Auth succeeds (or immediately when Step-Up is off). */
  withStepUp: <T>(action: StepUpAction, run: () => Promise<T>) => Promise<T | undefined>;
  settle: (confirmed: boolean) => void;
}

const NOOP_CONTROLLER: StepUpController = {
  request: null,
  confirmStepUp: async () => true,
  withStepUp: async (_action, run) => run(),
  settle: () => undefined,
};

const StepUpContext = createContext<StepUpController>(NOOP_CONTROLLER);

/**
 * Coordinates one Step-Up Auth confirmation modal at a time across Settings cards
 * (Security, Computer Use, Viby, Phone, Sync, and CLI engines).
 */
export function StepUpProvider({ children }: { children: ReactNode }) {
  const security = useSettings().data?.security;
  const activeRef = useRef(false);
  activeRef.current = Boolean(security?.lockEnabled && security?.stepUpAuth);

  const pendingRef = useRef<StepUpRequest | null>(null);
  const [request, setRequest] = useState<StepUpRequest | null>(null);

  const confirmStepUp = useCallback((action: StepUpAction): Promise<boolean> => {
    if (!activeRef.current) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const replaced = pendingRef.current;
      const next: StepUpRequest = { action, resolve };
      pendingRef.current = next;
      setRequest(next);
      replaced?.resolve(false);
    });
  }, []);

  const settle = useCallback((confirmed: boolean) => {
    const answered = pendingRef.current;
    pendingRef.current = null;
    setRequest(null);
    answered?.resolve(confirmed);
  }, []);

  const withStepUp = useCallback(
    async <T,>(action: StepUpAction, run: () => Promise<T>): Promise<T | undefined> => {
      const ok = await confirmStepUp(action);
      if (!ok) return undefined;
      return run();
    },
    [confirmStepUp],
  );

  const value = useMemo(() => ({ request, confirmStepUp, withStepUp, settle }), [request, confirmStepUp, withStepUp, settle]);
  return <StepUpContext.Provider value={value}>{children}</StepUpContext.Provider>;
}

export function useStepUp(): Pick<StepUpController, "confirmStepUp" | "withStepUp"> {
  const { confirmStepUp, withStepUp } = useContext(StepUpContext);
  return { confirmStepUp, withStepUp };
}

export function useStepUpState(): Pick<StepUpController, "request" | "settle"> {
  const { request, settle } = useContext(StepUpContext);
  return { request, settle };
}
