import type { MessageDescriptor } from "@lingui/core";
import { SHARING_EVENT_KINDS } from "@neore/backend/sharing-event-kinds";
import { describe, expect, it, vi } from "vitest";

import { actorLine, eventLabel, FILTERABLE_KINDS, itemLine, levelChange, subjectLine } from "./describe-event";

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            const message = String.raw({ raw: strings }, ...values);

            return { id: message, message };
        },
    };
});

const say = (descriptor: MessageDescriptor): string => descriptor.message ?? "";

describe("the words of a history row", () => {
    it("has a label of its own for every kind the server records", () => {
        expect(FILTERABLE_KINDS.toSorted((a, b) => a.localeCompare(b))).toStrictEqual(SHARING_EVENT_KINDS.toSorted((a, b) => a.localeCompare(b)));

        const labels = FILTERABLE_KINDS.map((kind) => say(eventLabel(kind)));

        expect(new Set(labels).size).toBe(FILTERABLE_KINDS.length);
        expect(labels).not.toContain("Sharing changed");
        expect(say(eventLabel("thread.something_new"))).toBe("Sharing changed");
    });

    it("names the person, the system and an erased account", () => {
        expect(say(actorLine({ type: "you" }))).toBe("By you");
        expect(say(actorLine({ name: "Bob", type: "person" }))).toBe("By Bob");
        expect(say(actorLine({ type: "deleted" }))).toBe("By a deleted account");
        expect(say(actorLine({ type: "system" }))).toBe("Done automatically");
        expect(say(subjectLine({ name: "Carol", type: "person" }))).toBe("For Carol");
        expect(say(actorLine({ name: "", type: "person" }))).toBe("By another member");
        expect(say(subjectLine({ type: "person" }))).toBe("For another member");
    });

    it("shows a title only when there is one, and the level change when there is one", () => {
        expect(say(itemLine({ itemKind: "thread" }))).toBe("A chat");
        expect(say(itemLine({ itemKind: "thread", itemTitle: "Plan" }))).toBe("Chat: Plan");
        expect(say(itemLine({ itemKind: "skill" }))).toBe("A skill");
        expect(levelChange({ levelFrom: "read", levelTo: "admin" }, say)).toBe("Read Only → Admin");
        expect(levelChange({ levelTo: "write" }, say)).toBe("Read & Write");
        expect(levelChange({}, say)).toBeUndefined();
    });
});
