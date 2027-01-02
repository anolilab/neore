/** What the end of a turn says of the run it was, for whoever started it (`run-origin.ts`). */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import type { RunCounts } from "../validators";
import { NOT_SENT } from "./host-stop";
import { textOfCode } from "./run-failure";
import type { RunEnd } from "./run-origin";
import type { RunRefusal } from "./run-place";
import { sessionOfThread } from "./sessions";

type Stream = Doc<"persistentStreams">;
type Failure = NonNullable<Stream["hostKeyFailure"]>;
type Session = Doc<"acpSessions"> | null | undefined;

/** The refusals of the computer that say the run was left out, not that something failed: only of one whose agent never heard of it. */
const LEFT_OUT: Readonly<Partial<Record<string, RunRefusal>>> = {
    unattended_day_full: "day_full",
    unattended_late: "late",
    unattended_off: "switch_off",
    unattended_others_full: "day_full",
    unattended_outdated: "outdated",
    unattended_turns_full: "busy",
};

/** What the computer says of a folder that takes no more worktrees: its core before a start (`START_TOO_MANY`), and its app as it makes one (`too_many`). */
export const NO_ROOM_PHRASES: ReadonlyArray<string> = ["this folder already has as many worktrees as this app keeps", "too many worktrees; remove one first"];

/** What no later run gets past until the person has done something at the computer. */
const PERSON_CURES: ReadonlySet<string> = new Set([
    "agent_mode",
    "agent_outdated",
    "names_command",
    "project_untrusted",
    "unattended_not_here",
    "web_search_on",
]);

const isLeftWithoutWorktree = (session: Session): session is Doc<"acpSessions"> & { worktreeReason: string } =>
    session?.worktreeState === "failed" && session.worktreeReason !== undefined;

/** Why the agent never opened, where the computer said more than that it did not. */
const whyNotOpened = (session: Session): Pick<Extract<RunEnd, { kind: "failed" }>, "message" | "outcome"> | undefined => {
    if (session?.startFailure === "agent_signed_out") {
        return { message: "The agent is signed out on the computer. Sign it in there, then run it again.", outcome: "user-fixable" };
    }

    return isLeftWithoutWorktree(session)
        ? { message: `The run got no worktree of its own, so the agent was not started: ${session.worktreeReason}.`, outcome: "transient" }
        : undefined;
};

export const runEndOf = async (
    ctx: Pick<MutationCtx, "db">,
    stream: Stream,
    end: { counts?: RunCounts; failure: Failure | undefined; isStopped: boolean; neverSent: boolean; text: string },
): Promise<RunEnd> => {
    const { counts, failure, isStopped, neverSent, text } = end;
    const said = { neverSent, text, ...(counts && { counts }) };

    if (isStopped) {
        return { ...said, kind: "stopped" };
    }

    if (failure === undefined) {
        return { ...said, kind: "done" };
    }

    const { code } = failure;
    const outcome = PERSON_CURES.has(code) ? ("user-fixable" as const) : ("transient" as const);

    if (!neverSent) {
        return { ...said, code, kind: "failed", message: textOfCode(failure, "unattended"), outcome };
    }

    const session = await sessionOfThread(ctx, stream.threadId as Id<"threads">);
    const reason = isLeftWithoutWorktree(session) && NO_ROOM_PHRASES.includes(session.worktreeReason) ? "no_room" : LEFT_OUT[code];

    if (reason !== undefined) {
        return { ...said, kind: "left_out", reason };
    }

    const message =
        code === NOT_SENT
            ? "The computer did not take the run, or could not start the agent. The chat says what is known of it."
            : textOfCode(failure, "unattended");

    return { ...said, code, kind: "failed", ...(whyNotOpened(session) ?? { message, outcome }) };
};
