/**
 * How the window groups waiting coding-agent requests, and when "Allow all once" may be offered. Pure, so the rule
 * is tested without a page.
 *
 * Allow all once is a batch of single answers, never a rule: it names the requests the bar showed when it was
 * drawn, the core answers exactly those, and a request that arrived afterwards is not among them.
 */
import type { RequestLike } from "@neore/ai/utils/permission-options";
import { allowSays } from "@neore/ai/utils/permission-options";
import { markUnseen, REQUEST_KINDS } from "@neore/ai/utils/unseen-text";

import type { PermissionView } from "../../acp/types";

export interface BarGroup {
    agentLabel: string;
    folder: string;
    requests: PermissionView[];
    sessionId: string;
}

/** One group per session, in the order the sessions first appear. */
export const groupBySession = (requests: PermissionView[]): BarGroup[] => {
    const groups: BarGroup[] = [];

    for (const request of requests) {
        let group = groups.find((candidate) => candidate.sessionId === request.sessionId);

        if (group === undefined) {
            group = { agentLabel: request.agentLabel, folder: request.folder, requests: [], sessionId: request.sessionId };
            groups.push(group);
        }

        group.requests.push(request);
    }

    return groups;
};

/**
 * The ids "Allow all once" would send, or `undefined` when it must not be offered: fewer than two requests, or any
 * of them without an allow-once option or without its full details to read.
 */
export const approveAllIds = (group: BarGroup): number[] | undefined => {
    if (group.requests.length < 2 || group.requests.some((request) => !request.batchable)) {
        return undefined;
    }

    return group.requests.map((request) => request.id);
};

/**
 * Changes whenever the set of waiting requests does, or whether one of them may be approved with others (the core marks a
 * session while its requests wait): the window redraws, so "Allow all once" never stays for ids the core now refuses, and
 * holds its buttons still while it settles.
 */
export const barSignature = (requests: PermissionView[]): string => requests.map((request) => `${String(request.id)}${request.batchable ? "b" : ""}`).join(",");

/** Names and ids that say no more than the button does by itself. */
const PLAIN_ALLOWS = new Set(["allow", "allow once"]);
const ID_JOINTS = /[-_]/gu;

const isPlainName = (name: string): boolean => PLAIN_ALLOWS.has(name.trim().toLowerCase());
const isPlainId = (optionId: string): boolean => PLAIN_ALLOWS.has(optionId.toLowerCase().replaceAll(ID_JOINTS, " "));

/**
 * The allow buttons of a request, one for each option: "Allow once" ("Start" for a plan), and after it the agent's own name for the option where that
 * tells more. One of several goes without its name only when its name and its id are both plain and no other is as plain, so no button looks like
 * less than it allows and no two look the same.
 */
export const allowButtons = (options: PermissionView["options"], request: RequestLike): { label: string; optionId: string }[] => {
    const named = options.map((option) => {
        return { name: markUnseen(option.name, { kind: REQUEST_KINDS.options }).plain, option };
    });
    // A blank name would leave its button looking plain as well.
    const plainNames = named.filter(({ name }) => name.trim() === "" || isPlainName(name)).length;
    // A plan is started rather than allowed; what is sent is the same option.
    const word = request.plan === undefined ? "Allow once" : "Start";

    return named.map(({ name, option }) => {
        const isPlain = options.length === 1 || (isPlainName(name) && isPlainId(option.optionId) && plainNames === 1);

        return { label: isPlain && allowSays([option], request) === undefined ? word : `${word}: ${name}`, optionId: option.optionId };
    });
};
