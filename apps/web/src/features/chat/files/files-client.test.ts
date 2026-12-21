import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => {
    return { request: vi.fn(), supported: true };
});

vi.mock("@/lib/native/device-bridge", () => {
    return { requestHostFiles: bridge.request, supportsHostFiles: () => bridge.supported };
});

vi.mock("@tanstack/react-query", () => {
    return { useMutation: vi.fn() };
});

vi.mock("@/lib/lunora/crpc", () => {
    return { useCRPC: vi.fn() };
});

const { attempt, createFilesClient, forgetFilesTickets, TICKET_REFRESH_MARGIN_MS } = await import("./files-client");

const NOW = 1_800_000_000_000;
const ticket = (expiresAt: number, payload = "p") => {
    return { expiresAt, issued: true as const, payload, signature: "s" };
};

describe("the files client", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        bridge.supported = true;
        bridge.request.mockReset();
        bridge.request.mockResolvedValue({ meta: { entries: [], truncated: false } });
        forgetFilesTickets();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("asks the backend once for requests that arrive together, then keeps the ticket until a minute before it lapses", async () => {
        const issue = vi.fn(async () => ticket(NOW + 5 * 60_000));
        const client = createFilesClient("t1", issue);

        await Promise.all([client.list(""), client.list("src"), client.read("a.ts")]);
        await client.list("");

        expect(issue).toHaveBeenCalledTimes(1);

        vi.setSystemTime(NOW + 5 * 60_000 - TICKET_REFRESH_MARGIN_MS + 1);
        await client.list("");

        expect(issue).toHaveBeenCalledTimes(2);
    });

    it("hands the shell the ticket and a relative path, never a folder", async () => {
        const client = createFilesClient("t1", async () => ticket(NOW + 300_000, "payload"));

        await client.list("src", "cursor");

        expect(bridge.request).toHaveBeenCalledWith({ after: "cursor", op: "list", rel: "src", ticket: { payload: "payload", signature: "s" } });
    });

    it("names the state of every way a request cannot be served, and shows no message", async () => {
        const refused = createFilesClient("t1", async () => {
            throw new Error("NOT_FOUND: procedure acp/files:issueTicket");
        });

        expect(await attempt(async () => await refused.list(""))).toEqual({ block: "refused" });

        forgetFilesTickets();

        const off = createFilesClient("t1", async () => {
            return { issued: false as const, reason: "switched_off" as const };
        });

        expect(await attempt(async () => await off.list(""))).toEqual({ block: "off" });

        forgetFilesTickets();
        bridge.request.mockRejectedValueOnce(new Error("Error invoking remote method: you declined showing files of this folder"));

        const declined = createFilesClient("t1", async () => ticket(NOW + 300_000));

        expect(await attempt(async () => await declined.list(""))).toEqual({ block: "declined" });
    });

    it("is not the desktop app without a shell, and asks the backend for nothing", async () => {
        bridge.supported = false;

        const issue = vi.fn();

        expect(await attempt(async () => await createFilesClient("t1", issue).list(""))).toEqual({ block: "not_desktop" });
        expect(issue).not.toHaveBeenCalled();
    });

    it("drops a ticket after a refusal it cannot name, so the next request asks for a new one", async () => {
        const issue = vi.fn(async () => ticket(NOW + 300_000));
        const client = createFilesClient("t1", issue);

        bridge.request.mockRejectedValueOnce(new Error("ticket has expired"));

        expect(await attempt(async () => await client.list(""))).toEqual({ block: "refused" });

        await client.list("");

        expect(issue).toHaveBeenCalledTimes(2);
    });

    it("asks for a new ticket after the computer says the session is not open, and keeps the ticket after a no or a rate limit", async () => {
        const issue = vi.fn(async () => ticket(NOW + 300_000));
        const client = createFilesClient("t1", issue);

        bridge.request.mockRejectedValueOnce(new Error("that session is not open on this computer"));
        expect(await attempt(async () => await client.list(""))).toEqual({ block: "ended" });

        bridge.request.mockRejectedValueOnce(new Error("too many requests; try again in a moment"));
        await attempt(async () => await client.list(""));
        bridge.request.mockRejectedValueOnce(new Error("you declined showing files of this folder"));
        await attempt(async () => await client.list(""));

        // One ticket for the first request, one after "not open"; the rate limit and the no did not drop it.
        expect(issue).toHaveBeenCalledTimes(2);
    });
});
