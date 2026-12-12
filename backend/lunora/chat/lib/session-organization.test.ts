/**
 * The organization of a request's own sign-in. A lookup that fails reads as the personal space (what a request that named no
 * organization always did), but it is logged, with the error's class and nothing that names the session or the person.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { readSessionOrganization } from "./session-organization";

const warned = vi.hoisted(() => {
    return { calls: [] as unknown[][] };
});

vi.mock("../../lib/logger", () => {
    const scoped = {
        debug: () => {},
        error: () => {},
        info: () => {},
        scope: () => scoped,
        warn: (...arguments_: unknown[]) => {
            warned.calls.push(arguments_);
        },
    };

    return { logger: scoped };
});

const NAMES = /session-secret-1|user-1/;

class SessionLookupError extends Error {}

const signedIn = (runQuery: () => Promise<unknown>) =>
    ({
        auth: {
            getIdentity: async () => {
                return { sessionId: "session-secret-1" };
            },
        },
        runQuery,
    }) as never;

beforeEach(() => {
    warned.calls.length = 0;
});

describe(readSessionOrganization, () => {
    it("gives the organization the session is active in", async () => {
        const runQuery = async () => {
            return { organizationId: "org-1" };
        };

        await expect(readSessionOrganization(signedIn(runQuery), "user-1")).resolves.toBe("org-1");
        expect(warned.calls).toStrictEqual([]);
    });

    it("reads a lookup that fails as the personal space, and logs the error's class only", async () => {
        const runQuery = async () => {
            throw new SessionLookupError("session session-secret-1 of user-1 is gone");
        };

        await expect(readSessionOrganization(signedIn(runQuery), "user-1")).resolves.toBeNull();
        expect(warned.calls).toHaveLength(1);
        expect(warned.calls[0]).toContainEqual({ error: "SessionLookupError" });
        expect(JSON.stringify(warned.calls)).not.toMatch(NAMES);
    });
});
