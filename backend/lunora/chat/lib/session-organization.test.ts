/**
 * The organization of a request's own sign-in, in three kinds: an organization, the personal space the server confirmed, and a space
 * it could not confirm. A lookup that fails is the third, never the second, and is logged with the error's class and nothing that
 * names the session or the person.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { readSessionOrganization, sessionOrganizationArgs } from "./session-organization";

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

class SessionLookupError extends Error {}

const NAMES = /session-secret-1|user-1/;

/** A request signed in with a session (`undefined`: none named) whose lookup answers `runQuery`. */
const signedIn = (runQuery: () => Promise<unknown>, sessionId: string | null = "session-secret-1") =>
    ({
        auth: {
            getIdentity: async () => (sessionId === null ? {} : { sessionId }),
        },
        runQuery,
    }) as never;

const answering = (value: unknown) => async () => value;

beforeEach(() => {
    warned.calls.length = 0;
});

describe(readSessionOrganization, () => {
    it("gives the organization the session is active in", async () => {
        await expect(readSessionOrganization(signedIn(answering({ organizationId: "org-1" })), "user-1")).resolves.toStrictEqual({
            kind: "organization",
            organizationId: "org-1",
        });
        expect(warned.calls).toStrictEqual([]);
    });

    it("gives the personal space only when the server confirmed a session in it", async () => {
        await expect(readSessionOrganization(signedIn(answering({ organizationId: null })), "user-1")).resolves.toStrictEqual({ kind: "personal" });
        expect(warned.calls).toStrictEqual([]);
    });

    it("gives an unknown space, not the personal one, for a lookup that fails, and logs the error's class only", async () => {
        const failing = async () => {
            throw new SessionLookupError("session session-secret-1 of user-1 is gone");
        };

        await expect(readSessionOrganization(signedIn(failing), "user-1")).resolves.toStrictEqual({ kind: "unknown" });
        expect(warned.calls).toHaveLength(1);
        expect(warned.calls[0]).toContainEqual({ error: "SessionLookupError" });
        expect(JSON.stringify(warned.calls)).not.toMatch(NAMES);
    });

    it("gives an unknown space for a session the server cannot place, and for a sign-in that names none", async () => {
        await expect(readSessionOrganization(signedIn(answering(null)), "user-1")).resolves.toStrictEqual({ kind: "unknown" });
        await expect(readSessionOrganization(signedIn(answering({ organizationId: "org-1" }), null), "user-1")).resolves.toStrictEqual({
            kind: "unknown",
        });
    });
});

describe(sessionOrganizationArgs, () => {
    it("names the organization, or that the space is unknown, and nothing for the personal space", () => {
        expect(sessionOrganizationArgs({ kind: "organization", organizationId: "org-1" })).toStrictEqual({ organizationId: "org-1" });
        expect(sessionOrganizationArgs({ kind: "unknown" })).toStrictEqual({ sessionOrganizationUnknown: true });
        expect(sessionOrganizationArgs({ kind: "personal" })).toStrictEqual({});
    });
});
