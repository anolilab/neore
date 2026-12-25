import { api } from "@neore/backend/api";
import type { OrganizationPolicy } from "@neore/ai/organization-policy";
import { parseOrganizationPolicy, parseOrganizationPolicyForSave } from "@neore/ai/organization-policy";

import type { LunoraFixture } from "../lunora";
import { lunora, lunoraError, lunoraPending, onStoryReset } from "../lunora";
import { ORGANIZATION } from "../session";

export interface OrganizationPolicyOptions {
    /** Whether the caller is the organization's owner (the server's own answer, `canEdit`). */
    canEdit?: boolean;
    /** The stored policy; `null` or absent: the organization has set none. */
    policy?: OrganizationPolicy | null;
    /** How the read fails, or `"pending"` for a read that never answers. */
    read?: "error" | "pending";
    revision?: number;
    /** The server answers for another organization than the page's (the session was switched in another tab). */
    answersForAnother?: boolean;
    /** The stored policy no longer parses: the read says `unreadable` and the owner can save over its revision. */
    unreadable?: boolean;
    /** How long a save takes to answer, so a story can act while it is pending. */
    saveDelayMs?: number;
}

const refOf = (reference: unknown): string => (reference as { __lunoraRef: string }).__lunoraRef;

/**
 * The organization policy as the server serves it: a read naming the space it is of, and a save that applies the real
 * parser, the organization pin and the revision check, so a story shows the server's own messages. The row is stateful
 * and starts again for each story.
 *
 * `writeElsewhere` is another owner's save landing: it moves the stored policy and its revision without this page knowing.
 */
export const organizationPolicyFixtures = (
    options: OrganizationPolicyOptions = {},
): {
    /** From now on the read fails (a refetch after a save was refused, say). */
    failReads: () => void;
    fixtures: LunoraFixture[];
    setElsewhere: (policy: OrganizationPolicy | null, revision: number) => void;
    writeElsewhere: (policy: OrganizationPolicy) => void;
} => {
    const startRevision = options.policy || options.unreadable ? (options.revision ?? 1) : 0;
    let policy: OrganizationPolicy | null = options.policy ?? null;
    let revision = startRevision;
    let unreadable = options.unreadable === true;
    let readsFail = false;

    onStoryReset(() => {
        policy = options.policy ?? null;
        revision = startRevision;
        unreadable = options.unreadable === true;
        readsFail = false;
    });

    const read = (): LunoraFixture => {
        if (options.read === "pending") {
            return lunoraPending(api.auth.organization_policy.getOrganizationPolicy);
        }

        if (options.read === "error") {
            return lunoraError(api.auth.organization_policy.getOrganizationPolicy, "INTERNAL", "The organization policy could not be read", 500);
        }

        const answer = lunora(api.auth.organization_policy.getOrganizationPolicy, () => {
            return {
                canEdit: options.canEdit ?? false,
                organizationId: options.answersForAnother ? "org_other" : ORGANIZATION.id,
                policy,
                ...((policy || unreadable) && { revision, updatedAt: Date.UTC(2026, 10, 4, 12) }),
                ...(unreadable && { unreadable: true }),
            };
        });

        return {
            ...answer,
            answer: async (args) => {
                if (readsFail) {
                    return { body: { error: { code: "INTERNAL", message: "The organization policy could not be read" } }, status: 500 };
                }

                return await answer.answer(args);
            },
        };
    };

    const write: LunoraFixture = {
        answer: async (args) => {
            if (options.saveDelayMs !== undefined) {
                await new Promise((resolve) => {
                    setTimeout(resolve, options.saveDelayMs);
                });
            }

            const { document, expectedRevision, organizationId } = args as { document: string; expectedRevision?: number; organizationId?: string };

            if (options.canEdit !== true) {
                return { body: { error: { code: "FORBIDDEN", message: "Only organization owners can change the organization policy" } }, status: 403 };
            }

            if (organizationId !== undefined && organizationId !== ORGANIZATION.id) {
                return { body: { error: { code: "FORBIDDEN", message: "You do not have access to this organization" } }, status: 403 };
            }

            const parsed = parseOrganizationPolicyForSave(document);

            if (!parsed.ok) {
                return { body: { error: { code: "BAD_REQUEST", message: parsed.error } }, status: 400 };
            }

            if (expectedRevision !== undefined && expectedRevision !== revision) {
                return {
                    body: { error: { code: "CONFLICT", message: "The organization's policy changed since you opened it. Reload it to see the change." } },
                    status: 409,
                };
            }

            policy = parsed.policy;
            revision += 1;
            unreadable = false;

            return { body: { result: { revision } }, status: 200 };
        },
        functionPath: refOf(api.auth.organization_policy.setOrganizationPolicy),
    };

    return {
        failReads: () => {
            readsFail = true;
        },
        fixtures: [read(), write],
        setElsewhere: (next, nextRevision) => {
            policy = next;
            revision = nextRevision;
            unreadable = false;
        },
        writeElsewhere: (next) => {
            const parsed = parseOrganizationPolicy(JSON.stringify(next));

            if (parsed.ok) {
                policy = parsed.policy;
                revision += 1;
                unreadable = false;
            }
        },
    };
};
