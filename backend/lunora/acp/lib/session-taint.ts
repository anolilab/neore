import type { Doc } from "../../_generated/dataModel";
import { HOST_HANDOFF_TAINT } from "../../agent/thread-summary-taint";
import { type DeviceTaintSource, mergeTaint } from "../../devices/lib/taint";
import { TAINT_VERSION } from "../../devices/lib/taint-version";
import { ORIGIN_TAINT } from "./origin";

/** What of a session says which untrusted content it holds. */
export type SessionTaint = Pick<Doc<"acpSessions">, "handoffSentAt" | "originPrompted" | "taintedBy" | "taintVersion">;

/**
 * The untrusted content an agent's session holds. A session from before `TAINT_VERSION` that was handed another chat's turns counts as
 * having read a page: its record could not name one yet, and what it was handed is not looked at again. What an API key sent is said by its own mark
 * (`originPrompted`), which is taken back when the prompt never reached the agent (`origin.ts#takeBackUnreached`).
 */
export const taintOfSession = (session: SessionTaint, takesHandoff = false): DeviceTaintSource[] =>
    mergeTaint(
        session.taintedBy,
        session.originPrompted === true ? ORIGIN_TAINT : undefined,
        session.taintVersion !== TAINT_VERSION && (takesHandoff || session.handoffSentAt !== undefined) ? ["web"] : undefined,
    );

/**
 * What a session that was to load the agent's saved one holds once the conversation is handed over instead: what the saved one held, and an agent's own words
 * about pages and files it read (`HOST_HANDOFF_TAINT`), which a session that did load is not handed.
 */
export const taintOfHandedOver = (session: SessionTaint): DeviceTaintSource[] => mergeTaint(taintOfSession(session), HOST_HANDOFF_TAINT);
