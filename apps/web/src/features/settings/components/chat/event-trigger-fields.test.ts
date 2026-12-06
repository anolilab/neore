import { describe, expect, it, vi } from "vitest";

import type { EventSource } from "./event-trigger-fields";
import { EMPTY_EVENT, eventFormFromSource, eventIsIncomplete, eventSourceFromForm } from "./event-trigger-fields";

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
