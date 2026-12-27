import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import useBearerRenewal from "./use-bearer-renewal";

const { readSession } = vi.hoisted(() => {
    return { readSession: vi.fn<() => Promise<{ status: string; token?: string }>>() };
});

vi.mock("@/lib/auth/server-functions", () => {
    return { getSessionAuthState: readSession };
});

const NOW = Date.UTC(2026, 11, 26, 12);
const LIFETIME_MS = 900_000;

const bearerOf = (sid: string, issuedAt = NOW): string =>
    `e30.${btoa(JSON.stringify({ exp: (issuedAt + LIFETIME_MS) / 1000, iat: issuedAt / 1000, sid, sub: "user" }))}.signature`;

const setAuthToken = vi.fn();
const client = { setAuthToken } as never;

interface Props {
    session: { id: string; userId: string } | undefined;
    token: string | null;
}

const start = (initialProps: Props) => renderHook(({ session, token }: Props) => useBearerRenewal(client, token, session), { initialProps });

describe("useBearerRenewal", () => {
    beforeEach(() => {
        vi.useFakeTimers({ now: NOW });
        vi.resetAllMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("installs the new session's bearer at once when the person's session was replaced", async () => {
        const token = bearerOf("old");
        const { rerender } = start({ session: { id: "old", userId: "user" }, token });

        await vi.advanceTimersByTimeAsync(1000);
        expect(readSession).not.toHaveBeenCalled();

        readSession.mockResolvedValue({ status: "authenticated", token: bearerOf("new") });
        rerender({ session: { id: "new", userId: "user" }, token });
        await vi.advanceTimersByTimeAsync(0);

        expect(setAuthToken).toHaveBeenCalledExactlyOnceWith(bearerOf("new"), "user");
    });

    it("asks at once only one time for a session, whatever the answer names", async () => {
        const session = { id: "new", userId: "user" };
        const { rerender } = start({ session, token: bearerOf("old") });

        readSession.mockResolvedValue({ status: "authenticated", token: bearerOf("other") });
        await vi.advanceTimersByTimeAsync(0);
        rerender({ session, token: bearerOf("other") });
        await vi.advanceTimersByTimeAsync(60_000);

        expect(readSession).toHaveBeenCalledOnce();
    });

    it("tries again a minute later when the renewal fails", async () => {
        readSession.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ status: "authenticated", token: bearerOf("new") });
        start({ session: { id: "new", userId: "user" }, token: bearerOf("old") });

        await vi.advanceTimersByTimeAsync(0);
        expect(setAuthToken).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(60_000);
        expect(setAuthToken).toHaveBeenCalledOnce();
    });

    it("leaves another person's bearer to the account switch, and renews on schedule otherwise", async () => {
        readSession.mockResolvedValue({ status: "unauthenticated" });
        start({ session: { id: "new", userId: "someone-else" }, token: bearerOf("old") });

        await vi.advanceTimersByTimeAsync(LIFETIME_MS * 0.8 - 1000);
        expect(readSession).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1000);
        expect(setAuthToken).toHaveBeenCalledExactlyOnceWith(null, null);
    });
});
