/** The first message of a chat that is started with it (`fan-out.ts`, `key-chats.ts`): what of the text goes on, and what a refusal of the send means for the start. */
import { stripHiddenText } from "@neore/ai/utils";
import type { LunoraError } from "lunorash/server";

import { LEFT_ORGANIZATION_MESSAGE } from "../../auth/lib/organization-policy";
import type { SendResult } from "../send";
import { MAX_SEND_CHARS } from "./constants";
import { HOST_NOT_UNDER_AUTO } from "./organization-cap";
import { type HostStartRefusal, hostStartError, OUTDATED_NOTICE, startFailureMessage } from "./start";

/** Every way a send can end that is not a turn. */
export type SendRefusalOutcome = Exclude<SendResult["outcome"], "sent">;

const TOO_LONG = "That message is too long for a coding agent.";

/** The message as it goes on: without hidden characters. Refused when nothing is left of it, or it is too long for a call. */
export const readPrompt = (raw: string): { text: string } | { refused: "empty" | "too_large" } => {
    const { text } = stripHiddenText(raw);

    if (text.trim() === "") {
        return { refused: "empty" };
    }

    return text.length > MAX_SEND_CHARS ? { refused: "too_large" } : { text };
};

export const promptRefusal = (refused: "empty" | "too_large"): LunoraError => hostStartError(refused, refused === "empty" ? "The message is empty." : TOO_LONG);

/** Of a chat this start just made: its session is new, nothing runs in it and it takes no edit. */
const CANNOT = ["failed", startFailureMessage("ineligible")] as const;

/** What a refused send means for the start it came with. Whole on purpose: a new outcome of a send does not compile until it is said here. */
const REFUSALS: Readonly<Record<SendRefusalOutcome, readonly [HostStartRefusal, string]>> = {
    busy: ["busy", startFailureMessage("busy")],
    context_unsupported: CANNOT,
    duplicate: CANNOT,
    earlier_session: CANNOT,
    fork_pending: CANNOT,
    key_codex_refused: CANNOT,
    left_organization: ["left_organization", LEFT_ORGANIZATION_MESSAGE],
    locked: CANNOT,
    moving: CANNOT,
    not_allowed: ["not_allowed", HOST_NOT_UNDER_AUTO],
    not_found: CANNOT,
    offline: ["offline", "That computer is not online."],
    outdated: ["outdated", OUTDATED_NOTICE],
    rate_limited: ["rate_limited", "You have sent many messages in a short time. Try again in a minute."],
    session_ended: CANNOT,
    session_starting: CANNOT,
    steered: CANNOT,
    too_large: ["too_large", TOO_LONG],
    turn_not_running: CANNOT,
    turn_running: CANNOT,
    worker_thread: CANNOT,
};

/** The error of a start whose first message was refused. Throwing it takes the chat, its session and both calls back together. */
export const firstMessageRefusal = (outcome: SendRefusalOutcome): LunoraError => hostStartError(...REFUSALS[outcome]);
