import type { Party } from "../../shared/inbox.js";
import { Handles, reachable, type Reachable } from "../agent-talk.js";
import { cliIn } from "../checkout.js";
import { cwdAllowed } from "../places.js";
import type { AgentTier, EngineRow, LiveSession } from "../types.js";
import type { ServiceCore } from "./core.js";

/** An agent `vibeforge task` can hand work to. */
export interface Teammate {
  name: string;
  handle: string;
  engine: string;
  goodAt: string;
  tier: AgentTier;
}

/** Who is there to talk to: the coding CLIs running in VibeForge, each by a handle that stays its own, and the agents. */
export class Roster {
  private readonly handles = new Handles();

  constructor(private readonly core: ServiceCore) {}

  /** Every coding CLI that can be reached. The engines and each agent are read once for the lot, not once per CLI. */
  list(): Reachable[] {
    const rows = this.core.store.readEngineRows();
    const agents = new Map<string, string | null>();
    return reachable(
      [...this.core.live.values()],
      {
        agent: (id) => {
          if (!agents.has(id)) agents.set(id, this.core.store.getAgent(id)?.name ?? null);
          return agents.get(id) ?? null;
        },
        engine: (session) => this.engineOf(session, rows),
      },
      this.handles,
    );
  }

  /** One end of a message: this CLI, as it is now. */
  party({ ptyId, label, handle }: Pick<Reachable, "ptyId" | "label" | "handle">): Party {
    const session = this.core.live.get(ptyId);
    return { label, handle, ptyId, cli: session ? cliIn(session) : null, runId: session?.runId ?? null, workspaceId: session?.workspaceId ?? null };
  }

  /** The same for a terminal; null when no coding CLI runs in it any more. */
  partyAt(ptyId: string): Party | null {
    const item = this.list().find((one) => one.ptyId === ptyId);
    return item ? this.party(item) : null;
  }

  engineOf(session: LiveSession, rows: readonly EngineRow[] = this.core.store.readEngineRows()): { id: string; label: string; bin: string } | null {
    const id = session.programEngineId || (session.runId ? this.core.store.getRun(session.runId)?.engine : null) || null;
    if (!id) return null;
    const row = rows.find((item) => item.id === id);
    return { id, label: row?.label ?? id, bin: row?.bin ?? id };
  }

  /** The agents allowed in the workspace of the CLI in this terminal, or all of them from outside one. */
  teamFor(fromPty: string | null): Teammate[] {
    const session = fromPty ? this.core.live.get(fromPty) : undefined;
    const folder = this.core.workspaceById(session?.workspaceId)?.path ?? null;
    const rows = this.core.store.readEngineRows();
    return (
      this.core.store
        .listAgents()
        .filter((agent) => !folder || cwdAllowed(folder, agent.places))
        // An agent's id is the name `vibeforge task` takes; a cut of the name could be another agent's.
        .map((agent) => ({ name: agent.name, handle: agent.id, engine: rows.find((row) => row.id === agent.engine)?.label ?? agent.engine, goodAt: agent.goodAt, tier: agent.tier }))
    );
  }
}
