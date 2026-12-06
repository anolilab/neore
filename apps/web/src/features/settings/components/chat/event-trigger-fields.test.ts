import { describe, expect, it, vi } from "vitest";

import type { EventSource } from "./event-trigger-fields";
import { EMPTY_EVENT, eventFormFromSource, eventIsIncomplete, eventSourceFromForm, gmailAccounts } from "./event-trigger-fields";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" }, t: String.raw };
        },
    };
});

const MAIL: EventSource = {
    connectionId: "conn-1",
    cooldownMinutes: 30,
    filter: "from:client@example.com",
    intervalMinutes: 10,
    kind: "connector",
    provider: "gmail",
};

describe("the mail source of the event form", () => {
    it("is incomplete until an account is picked", () => {
        expect(eventIsIncomplete({ ...EMPTY_EVENT, kind: "connector" })).toBe(true);
        expect(eventIsIncomplete({ ...EMPTY_EVENT, connectionId: "conn-1", kind: "connector" })).toBe(false);
        // The server refuses a mail period above 60 minutes, so the form stays incomplete with one.
        const mail = { ...EMPTY_EVENT, connectionId: "conn-1", kind: "connector" } as const;

        expect(eventIsIncomplete({ ...mail, intervalMinutes: "60", cooldownMinutes: "60" })).toBe(false);
        expect(eventIsIncomplete({ ...mail, intervalMinutes: "61" })).toBe(true);
        expect(eventIsIncomplete({ ...mail, cooldownMinutes: "61" })).toBe(true);
        // A period that is typed but not a whole number is not dropped for the server's default.
        expect(eventIsIncomplete({ ...mail, intervalMinutes: "60.5" })).toBe(true);
        expect(eventIsIncomplete({ ...mail, cooldownMinutes: "1e2" })).toBe(true);
        expect(eventIsIncomplete({ ...mail, cooldownMinutes: "", intervalMinutes: "" })).toBe(false);
    });

    it("sends the account and the search terms, trimmed, and leaves an empty search out", () => {
        expect(eventSourceFromForm({ ...EMPTY_EVENT, connectionId: "conn-1", filter: "  from:a@b.c ", kind: "connector" })).toEqual({
            connectionId: "conn-1",
            cooldownMinutes: 60,
            filter: "from:a@b.c",
            intervalMinutes: 15,
            kind: "connector",
            provider: "gmail",
        });
        expect(eventSourceFromForm({ ...EMPTY_EVENT, connectionId: "conn-1", kind: "connector" })).not.toHaveProperty("filter");
    });

    it("reads a stored source back into the same source", () => {
        expect(eventSourceFromForm(eventFormFromSource(MAIL))).toEqual(MAIL);
    });
});

describe("gmailAccounts", () => {
    const NOW = 1_000_000;
    const entry = (connection: { hasRefreshToken?: boolean; status: "connected" | "disconnected" | "error" | "expired"; tokenExpiresAt?: number }) => {
        return { configured: true, connection: { accountLabel: "ada@example.com", id: "conn-1", ...connection } };
    };

    it("offers a connected account", () => {
        expect(gmailAccounts(entry({ status: "connected" }), NOW)).toStrictEqual([{ id: "conn-1", label: "ada@example.com" }]);
        expect(gmailAccounts(entry({ hasRefreshToken: true, status: "connected", tokenExpiresAt: NOW - 1 }), NOW)).toHaveLength(1);
    });

    it("offers no account whose token lapsed with no way to renew it, or one that is not connected", () => {
        expect(gmailAccounts(entry({ hasRefreshToken: false, status: "connected", tokenExpiresAt: NOW - 1 }), NOW)).toStrictEqual([]);
        expect(gmailAccounts(entry({ status: "expired" }), NOW)).toStrictEqual([]);
        expect(gmailAccounts(entry({ status: "disconnected" }), NOW)).toStrictEqual([]);
        expect(gmailAccounts({ configured: true, connection: null }, NOW)).toStrictEqual([]);
        expect(gmailAccounts(undefined, NOW)).toStrictEqual([]);
    });
});
