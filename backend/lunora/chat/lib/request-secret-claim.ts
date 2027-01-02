/**
 * Answering a `requestSecret` card (`chat/tools/request-secret.ts`) and keeping
 * the value it carries — `answerSecretRequest`'s core, kept apart from the
 * procedure so it can be driven against a real schema in tests.
 *
 * It is `claimToolApproval` plus one rule each way, like `claimAskUserAnswer`:
 * the claimed request must be a `requestSecret` call, and a saved value must be
 * non-empty and fit the destination the agent named. A throw rolls the claim
 * back. Saving encrypts the value into `requestedSecrets` and hands back only the
 * reference; declining stores nothing. A header's destination also gets the URL of
 * the named server as it is now, so the value goes to that server later and not to
 * another that takes the name.
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { isWeakHeaderSecret, MIN_SECRET_CHARS } from "../../lib/header-secret";
import type { SecretFormat, SecretUse } from "../tools/request-secret-constants";
import {
    asTypedSecret,
    REQUEST_SECRET_TOOL_NAME,
    SECRET_DECLINED_REASON,
    SECRET_FIELD_NAME_RE,
    SECRET_FIELDS_MAX,
    SECRET_FORMAT_INVALID,
    REFS_ANSWER_PREFIX,
    SECRET_HEADER_VALUE_FORBIDDEN_RE,
    SECRET_HEADER_WEAK,
    SECRET_LABEL_MAX,
    SECRET_SERVER_MOVED,
    secretFormatProblem,
} from "../tools/request-secret-constants";
import { invalidSecretUse, secretValueMax, storeRequestedSecret } from "./secret-requests";
import type { ClaimResult } from "./tool-approval-claim";
import { claimToolApproval, findPendingRequestOnLatestTurn } from "./tool-approval-claim";
import { cutText } from "../../lib/cut-text";

/** `value` answers the first field; `more` the others, in the order the request listed them. */
export type SecretReply = { kind: "decline" } | { kind: "save"; more?: ReadonlyArray<{ expectedUrl: string; value: string }>; value: string };

/** `ref` for a request with one destination; `refs` (by field name) for one with `fields`. */
export type SecretClaim = ClaimResult & { providerKeySaves?: number; ref?: string; refs?: Record<string, string>; use?: SecretUse };

interface StoredRequest {
    fields?: unknown;
    format?: unknown;
    label?: unknown;
    use?: unknown;
}

/** One secret the request asks for, read back from the call's saved input. */
export interface AskedField {
    format?: SecretFormat;
    label: string;
    name?: string;
    use: SecretUse;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const asUse = (value: unknown): SecretUse | undefined => {
    if (!isRecord(value)) {
        return undefined;
    }

    if (value.kind === "provider_key" && typeof value.provider === "string") {
        return { kind: "provider_key", provider: value.provider };
    }

    if (value.kind === "mcp_header" && typeof value.header === "string" && typeof value.server === "string") {
        return { header: value.header, kind: "mcp_header", server: value.server };
    }

    return undefined;
};

const asFormat = (value: unknown): SecretFormat | undefined => {
    if (!isRecord(value)) {
        return undefined;
    }

    return {
        ...(typeof value.prefix === "string" && value.prefix.length > 0 && { prefix: value.prefix }),
        ...(typeof value.minLength === "number" && Number.isSafeInteger(value.minLength) && value.minLength > 0 && { minLength: value.minLength }),
    };
};

/** The secrets the saved call asked for: its `fields`, or the one `use`. `undefined` when the input names no valid destination. */
export const askedFields = (input: StoredRequest): AskedField[] | undefined => {
    if (input.fields === undefined) {
        const use = asUse(input.use);

        return use === undefined || invalidSecretUse(use) !== undefined
            ? undefined
            : [{ format: asFormat(input.format), label: typeof input.label === "string" ? cutText(input.label, SECRET_LABEL_MAX) : "Secret", use }];
    }

    if (!Array.isArray(input.fields) || input.fields.length === 0 || input.fields.length > SECRET_FIELDS_MAX || input.use !== undefined) {
        return undefined;
    }

    const names = new Set<string>();
    const fields: AskedField[] = [];

    for (const raw of input.fields as unknown[]) {
        const field = isRecord(raw) ? raw : {};
        const use = asUse(field.use);

        if (
            use === undefined ||
            invalidSecretUse(use) !== undefined ||
            typeof field.name !== "string" ||
            !SECRET_FIELD_NAME_RE.test(field.name) ||
            names.has(field.name)
        ) {
            return undefined;
        }

        names.add(field.name);
        fields.push({
            format: asFormat(field.format),
            label: typeof field.label === "string" ? cutText(field.label, SECRET_LABEL_MAX) : field.name,
            name: field.name,
            use,
        });
    }

    return fields;
};

/** The destination with the address of the server it names, which must be exactly one of the owner's saved ones. */
export const withServerUrl = async (ctx: Pick<MutationCtx, "db">, ownerId: string, use: SecretUse, expectedUrl: string | undefined): Promise<SecretUse> => {
    if (use.kind !== "mcp_header") {
        return use;
    }

    const preferences = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", ownerId))
        .unique();
    const matches = (preferences?.mcpServers ?? []).filter((server) => server.name === use.server);

    if (matches.length === 0) {
        throw new LunoraError("BAD_REQUEST", `There is no saved MCP server named "${use.server}"; add it in Settings first`);
    }

    if (matches.length > 1) {
        throw new LunoraError("BAD_REQUEST", `More than one saved MCP server is named "${use.server}"; rename one in Settings first`);
    }

    const { url } = matches[0]!;

    // The card showed an address; the value goes to that one or nowhere, never to what the name points at by now.
    if (expectedUrl === undefined || expectedUrl !== url) {
        throw new LunoraError(
            "BAD_REQUEST",
            `The address of the MCP server "${use.server}" changed since this request was shown. Reload the request and check it again`,
            { data: { code: SECRET_SERVER_MOVED } },
        );
    }

    return { ...use, url };
};

/** Refuses a header's value a coding agent could read off the server's answers, or guess. Says the rule, never the value. `field`: its place on a card. */
export const assertStrongHeaderSecret = (value: string, field?: number): void => {
    if (isWeakHeaderSecret(value)) {
        throw new LunoraError(
            "BAD_REQUEST",
            `The value is too short or too easy to guess. Besides a word like Bearer or a user name it needs at least ${MIN_SECRET_CHARS} characters, not only digits and not a few that repeat`,
            { data: { code: SECRET_HEADER_WEAK, ...(field !== undefined && { field }) } },
        );
    }
};

/**
 * The values the person gave, each held against its own field of the request and bound to the address of the server it names: every one is checked before any
 * is kept. Shared with a coding agent's request on a computer (`acp/secret-requests.ts`), which keeps none of them but saves each where it goes.
 */
export const prepareSecretAnswers = async (
    ctx: Pick<MutationCtx, "db">,
    ownerId: string,
    asked: ReadonlyArray<AskedField>,
    answers: ReadonlyArray<{ expectedUrl: string | undefined; value: string }>,
): Promise<{ field: AskedField; use: SecretUse; value: string }[]> => {
    if (answers.length !== asked.length) {
        throw new LunoraError("BAD_REQUEST", "Provide a value for every field of the request");
    }

    // Every value is checked before the first is stored, so a refusal leaves nothing behind (a throw also rolls the claim back).
    const prepared: { field: AskedField; use: SecretUse; value: string }[] = [];

    for (const [index, field] of asked.entries()) {
        const { expectedUrl: fieldUrl, value: raw } = answers[index]!;
        const value = asTypedSecret(raw);

        if (value.length === 0 || value.length > secretValueMax(field.use)) {
            throw new LunoraError("BAD_REQUEST", "Provide a value that fits where it is going");
        }

        const problem = secretFormatProblem(value, field.format);

        if (problem !== undefined) {
            // Names the rule, never the value.
            throw new LunoraError(
                "BAD_REQUEST",
                problem === "prefix"
                    ? `The value does not start with "${field.format?.prefix ?? ""}", as the request requires. Check it and try again`
                    : `The value is shorter than the ${field.format?.minLength ?? 0} characters the request requires. Check it and try again`,
                { data: { code: SECRET_FORMAT_INVALID, field: index } },
            );
        }

        if (field.use.kind === "mcp_header" && SECRET_HEADER_VALUE_FORBIDDEN_RE.test(value)) {
            throw new LunoraError("BAD_REQUEST", "A header value cannot contain a line break, a control character or a character above U+00FF");
        }

        if (field.use.kind === "mcp_header") {
            assertStrongHeaderSecret(value, index);
        }

        prepared.push({ field, use: await withServerUrl(ctx, ownerId, field.use, fieldUrl), value });
    }

    return prepared;
};

export const claimSecretAnswer = async (
    ctx: Pick<MutationCtx, "db">,
    args: {
        answeredByImpersonator: boolean;
        approvalId: string;
        callerId: string;
        /** The server address the card displayed; a header save without it, or with one the saved server no longer has, is refused. */
        expectedUrl: string | undefined;
        now: number;
        reply: SecretReply;
        threadId: Id<"threads">;
        unlockProof?: string | null;
    },
): Promise<SecretClaim> => {
    const { answeredByImpersonator, approvalId, callerId, expectedUrl, now, reply, threadId, unlockProof } = args;
    const claim = await claimToolApproval(ctx, {
        answeredByImpersonator,
        approvalId,
        callerId,
        decision: reply.kind === "save" ? "approve" : "deny",
        threadId,
        unlockProof,
    });

    if (claim.kind !== "claimed") {
        return claim;
    }

    if (claim.toolName !== REQUEST_SECRET_TOOL_NAME) {
        throw new LunoraError("BAD_REQUEST", "This request is not a secret request");
    }

    if (reply.kind === "decline") {
        return claim;
    }

    // The call's own input names the destination(s): the card showed them, and each value is bound to its own.
    const requested = await findPendingRequestOnLatestTurn(ctx, threadId, approvalId);
    const input = (isRecord(requested?.input) ? requested.input : {}) as StoredRequest;
    const asked = askedFields(input);

    if (asked === undefined) {
        throw new LunoraError("BAD_REQUEST", "This secret request has no valid destination");
    }

    // A continuation runs as the owner, but a consumer spends a reference only in a turn the owner started (`takeRequestedSecret`):
    // a value stored for a collaborator's turn could never be used.
    if (claim.config.startedBy !== claim.ownerId) {
        throw new LunoraError(
            "BAD_REQUEST",
            "Only a reply you started can use a secret, and someone else started this one. Decline it, or ask again in your own message",
        );
    }

    const prepared = await prepareSecretAnswers(ctx, claim.ownerId, asked, [{ expectedUrl, value: reply.value }, ...(reply.more ?? [])]);
    const refs: string[] = [];

    for (const { field, use, value } of prepared) {
        refs.push(
            await storeRequestedSecret(ctx, {
                approvalId,
                label: field.label,
                now,
                ...(claim.config.replyKey !== undefined && { replyKey: claim.config.replyKey }),
                threadId,
                use,
                userId: claim.ownerId,
                value,
            }),
        );
    }

    if (input.fields === undefined) {
        return { ...claim, providerKeySaves: prepared[0]!.use.kind === "provider_key" ? 1 : 0, ref: refs[0]!, use: prepared[0]!.use };
    }

    return {
        ...claim,
        providerKeySaves: prepared.filter(({ use }) => use.kind === "provider_key").length,
        refs: Object.fromEntries(asked.map((field, index) => [field.name!, refs[index]!])),
    };
};

/** What `resumeClaimedRun` gets: the reference for a saved value, a denial for a decline — never the value. */
export const secretResumeArgs = (claim: SecretClaim & { kind: "claimed" }): { answer: string; approved: true } | { approved: false; denyReason: string } => {
    if (claim.refs !== undefined) {
        return { answer: `${REFS_ANSWER_PREFIX}${JSON.stringify(claim.refs)}`, approved: true };
    }

    return claim.ref === undefined ? { approved: false, denyReason: SECRET_DECLINED_REASON } : { answer: claim.ref, approved: true };
};
