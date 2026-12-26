/**
 * Stacks of pull requests on GitHub: reading one, and merging a pull request of one with every open pull request below it.
 *
 * Merging a stacked pull request lands every open one below it, and only the background merge (`merge-async`) takes a stack. Its
 * `sha` pins the top pull request alone, so the caller re-reads the stack right before the call (`beforeWrite`) and refuses when it
 * differs from what the person confirmed. The body always asks the host to apply its rules: `bypass_rules` is `false`, written here and
 * nowhere else, and no caller can set it. The merge action is left to the host's default (a merge queue when the branch has one).
 *
 * The stack's order is never taken on trust: the members must form the host's chain of branches (each based on the head of the one
 * below it, the bottom on the stack's base), and the host must list as many as it says the stack has. Otherwise the read throws, so
 * nothing is merged from part of a stack.
 */
import z from "zod/v4";

import { HostApiError } from "../origin-fetch";
import type { HostRequest } from "../origin-fetch";
import { parse, readJson } from "../response";
import type { BackgroundMerge, MergeMethod, MergeRequest, PullRequestStack, StackMember } from "../types";
import { cutText } from "../../lib/cut-text";

/** Members one stack read takes: a stack longer than this is refused as unreadable, never cut. */
export const STACK_MAX_MEMBERS = 100;

/** Longest failure reason from the host that is passed on, as for any refused write. */
const REASON_MAX_CHARS = 300;

const SHA = /^[0-9a-f]{40,64}$/u;

/** A background merge's id as the host names it; checked before it goes into a path, since it comes back from a client. */
export const BACKGROUND_MERGE_ID = /^[\w-]{1,100}$/u;

/** The `stack` field of a pull request: absent or `null` when it is in none. */
export const pullStackSchema = z
    .object({
        base: z.object({ ref: z.string(), sha: z.string() }),
        number: z.int().positive(),
        size: z.int().positive().optional(),
    })
    .nullish();

const pullWithStackSchema = z.object({ head: z.object({ sha: z.string() }), stack: pullStackSchema });

const memberSchema = z.object({
    base: z.object({ ref: z.string() }),
    draft: z.boolean(),
    head: z.object({ ref: z.string(), sha: z.string() }),
    merged_at: z.string().nullable().optional(),
    number: z.int().positive(),
    state: z.enum(["closed", "open"]),
    title: z.string().optional(),
});

const stackSchema = z.object({
    base: z.object({ ref: z.string() }),
    number: z.int().positive(),
    pull_requests: z.array(memberSchema).max(STACK_MAX_MEMBERS),
});

type ListedMember = z.infer<typeof memberSchema>;

const unreadable = (why: string): HostApiError => new HostApiError(`The stack could not be read in full: ${why}`, 0);

/**
 * Whether the listed members run from the bottom up as the host's chain of branches: each is based on the head branch of the one listed
 * before it, the first on the stack's base. A member whose every predecessor has merged may instead be based on the stack's base (the
 * host retargets the next one when the one below lands). A merged member above an unmerged one is not a stack we can read.
 */
const isChainOrder = (stackBase: string, members: ListedMember[]): boolean => {
    let allBelowMerged = true;
    let previousHead: string | undefined;

    for (const member of members) {
        const merged = member.merged_at != null;
        const onPrevious = previousHead !== undefined && member.base.ref === previousHead;
        const onBase = allBelowMerged && member.base.ref === stackBase;

        if (!onPrevious && !onBase) {
            return false;
        }

        if (merged && !allBelowMerged) {
            return false;
        }

        allBelowMerged &&= merged;
        previousHead = member.head.ref;
    }

    return true;
};

const memberOf = (member: ListedMember): StackMember => {
    const state: StackMember["state"] = member.merged_at == null ? member.state : "merged";

    return { draft: member.draft, headSha: member.head.sha, number: member.number, state, title: member.title ?? "" };
};

/**
 * The stack a pull request is in, read with the pull request's own `stack` field (which names the base commit) and its head. `repo` is
 * the driver's `/repos/{owner}/{name}` path.
 */
export const stackOf = async (
    request: HostRequest,
    repo: string,
    number: number,
    pull: { head?: { sha: string }; stack?: z.infer<typeof pullStackSchema> },
): Promise<PullRequestStack | null> => {
    const placed = pull.stack;

    if (placed == null) {
        return null;
    }

    const stack = parse(stackSchema, await readJson(await request(`${repo}/stacks/${String(placed.number)}`)));

    if (stack.number !== placed.number || stack.base.ref !== placed.base.ref) {
        throw unreadable("the stack is not the one the pull request names");
    }

    const members = stack.pull_requests;
    const numbers = new Set(members.map((member) => member.number));
    const own = members.find((member) => member.number === number);

    if (numbers.size !== members.length || (placed.size !== undefined && placed.size !== members.length)) {
        throw unreadable("the host did not list every member");
    }

    if (own === undefined || (pull.head !== undefined && pull.head.sha !== own.head.sha)) {
        throw unreadable("the pull request is not listed as it was read");
    }

    if (!isChainOrder(stack.base.ref, members)) {
        throw unreadable("the members are not in the order of their branches");
    }

    return { baseBranch: placed.base.ref, baseSha: placed.base.sha, members: members.map((member) => memberOf(member)), number: stack.number };
};

/**
 * A stack read that may not be trustworthy (a member missing, an order that is not the chain of branches) or could not be had, as
 * `unreadable`; a refusal of the account fails the read as it would without the stack.
 */
export const stackOrUnreadable = async (read: () => Promise<PullRequestStack | null>): Promise<PullRequestStack | "unreadable" | null> => {
    try {
        return await read();
    } catch (error) {
        if (error instanceof HostApiError && !error.rateLimited && (error.status === 0 || error.status === 404 || error.status >= 500)) {
            return "unreadable";
        }

        throw error;
    }
};

/** Reads the pull request, then its stack when it is in one: one request for a pull request in none, two for one in a stack. */
export const readStack = async (request: HostRequest, repo: string, number: number): Promise<PullRequestStack | null> => {
    const pull = parse(pullWithStackSchema, await readJson(await request(`${repo}/pulls/${String(number)}`)));

    return await stackOf(request, repo, number, pull);
};

const backgroundSchema = z.object({
    details: z
        .object({
            expected_head_sha: z.string().optional(),
            message: z.string().optional(),
            sha: z.string().nullish(),
            uuid: z.string().optional(),
        })
        .optional(),
    status: z.enum(["enqueued", "failed", "merged", "pending"]),
});

/** A background merge's answer as ours; a pending one without an id we can use is not an answer we can follow, so it throws. */
const backgroundOf = (body: z.infer<typeof backgroundSchema>): BackgroundMerge => {
    switch (body.status) {
        case "enqueued": {
            return { state: "enqueued" };
        }
        case "failed": {
            return { reason: body.details?.message === undefined ? null : cutText(body.details.message, REASON_MAX_CHARS), state: "failed" };
        }
        case "merged": {
            return { sha: body.details?.sha ?? null, state: "merged" };
        }
        default: {
            const uuid = body.details?.uuid;

            if (uuid === undefined || !BACKGROUND_MERGE_ID.test(uuid)) {
                throw new Error("A pending merge without an id");
            }

            return { state: "pending", uuid };
        }
    }
};

/**
 * The merge already waiting that a 409 names, when it is this merge (a second click, a second tab): the same head, the same method and
 * the host's rules applied. It is then followed as one. Anyone else's request, or a body that names none, stays the host's refusal.
 */
const waitingFor = (hostBody: string | undefined, headSha: string, method: MergeMethod): BackgroundMerge | undefined => {
    try {
        const parsed = JSON.parse(hostBody ?? "") as { details?: unknown };
        const details = (typeof parsed.details === "object" && parsed.details !== null ? parsed.details : parsed) as {
            bypass_rules?: unknown;
            expected_head_sha?: unknown;
            merge_method?: unknown;
            uuid?: unknown;
        };
        const ours = details.expected_head_sha === headSha && details.merge_method === method && (details.bypass_rules ?? false) === false;

        return ours && typeof details.uuid === "string" && BACKGROUND_MERGE_ID.test(details.uuid) ? { state: "pending", uuid: details.uuid } : undefined;
    } catch {
        return undefined;
    }
};

/**
 * ONE `PUT .../merge-async` for a stacked pull request, pinned to its head. `beforeWrite` runs immediately before it: the caller's check of
 * the whole stack. The body is fixed here: the method, the head, and the host's rules applied (`bypass_rules: false`).
 */
export const mergeStack = async (
    request: HostRequest,
    repo: string,
    number: number,
    merge: MergeRequest,
    beforeWrite?: () => Promise<void>,
): Promise<BackgroundMerge> => {
    if (!SHA.test(merge.headSha)) {
        throw new HostApiError("Not a commit id", 404);
    }

    await beforeWrite?.();

    let response: Response;

    try {
        response = await request(`${repo}/pulls/${String(number)}/merge-async`, {
            json: { bypass_rules: false, merge_method: merge.method, sha: merge.headSha },
            method: "PUT",
        });
    } catch (error) {
        if (error instanceof HostApiError && error.status === 409 && !error.rateLimited) {
            const waiting = waitingFor(error.hostBody, merge.headSha, merge.method);

            if (waiting !== undefined) {
                return waiting;
            }
        }

        throw error;
    }

    try {
        return backgroundOf(parse(backgroundSchema, await readJson(response)));
    } catch {
        // The host answered 2xx, so it took the request; what it said cannot be read.
        throw new HostApiError("The host's answer to the merge could not be read", 0, false, { unconfirmed: true });
    }
};

/** Where a background merge stands, by its id. The host keeps a result a day after its last change: past that it is a 404. */
export const readBackgroundMerge = async (request: HostRequest, repo: string, number: number, id: string): Promise<BackgroundMerge> => {
    if (!BACKGROUND_MERGE_ID.test(id)) {
        throw new HostApiError("Not a merge id", 404);
    }

    const body = parse(backgroundSchema, await readJson(await request(`${repo}/pulls/${String(number)}/merge-async/${id}`)));

    try {
        return backgroundOf(body);
    } catch {
        throw new HostApiError("The host's answer about the merge could not be read", 0);
    }
};
