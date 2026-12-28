import { describe, expectTypeOf, it } from "vitest";
import type { answerTalk } from "../../electron/ipc.js";
import type { TalkAnswer, TalkAnswers, TalkRefusal, TalkRequest } from "../../src/core/control.js";
import type { TaskResult, TellResult, WhoResult } from "../../src/core/service/messages.js";
import type { TeamService } from "../../src/core/team-service.js";

// scripts/talk.mjs (`vibeforge tell|who|inbox|task|apply|remember`) reads the window's answers as TalkAnswers.
// These hold that type to what the service hands the control socket, so the two can't drift
// apart; they fail in `npm run typecheck`, not at run time.
describe("the answers vibeforge tell|who|inbox|task|apply|remember read", () => {
  it("are what the team service returns", () => {
    // `who` gets ok: true added in electron/main.ts; a window still starting refuses any request.
    expectTypeOf<({ ok: true } & WhoResult) | TalkRefusal>().toExtend<TalkAnswers["who"]>();
    expectTypeOf<Awaited<ReturnType<TeamService["orchestrator"]["crew"]["receive"]>>>().toExtend<TalkAnswers["viby"]>();
    expectTypeOf<TellResult>().toExtend<TalkAnswers["tell"]>();
    expectTypeOf<ReturnType<TeamService["inboxCommand"]>>().toExtend<TalkAnswers["inbox"]>();
    expectTypeOf<TaskResult>().toExtend<TalkAnswers["task"]>();
    expectTypeOf<Awaited<ReturnType<TeamService["applyHandedTask"]>>>().toExtend<TalkAnswers["apply"]>();
    expectTypeOf<ReturnType<TeamService["rememberFromPty"]>>().toExtend<TalkAnswers["remember"]>();
    expectTypeOf<ReturnType<TeamService["presentInViewer"]>>().toExtend<TalkAnswers["show"]>();
  });

  it("each come with how many messages wait, when any do", () => {
    expectTypeOf<Awaited<ReturnType<typeof answerTalk>>>().toEqualTypeOf<TalkAnswer>();
    expectTypeOf<{ [Op in TalkRequest["op"]]: TalkAnswer<Op>["unread"] }>().toEqualTypeOf<Record<keyof TalkAnswers, number | undefined>>();
  });
});
