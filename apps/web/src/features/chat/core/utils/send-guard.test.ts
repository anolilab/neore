import { MAX_PROMPT_CHARS } from "@neore/ai/constants";
import { describe, expect, it } from "vitest";

import type { DraftRefusal, DraftState, RouteState, SendRoute } from "./send-guard";
import { draftRefusal, sendRoute } from "./send-guard";

const ok: DraftState = { isBusy: false, looksLikeSecret: () => false, text: "a prompt" };
const idle: RouteState = { canQueue: true, isOffline: false, isStreaming: false };

describe("draftRefusal: the guards of every send", () => {
    const cases: [string, Partial<DraftState>, DraftRefusal | undefined][] = [
        ["a prompt", {}, undefined],
        ["nothing but whitespace", { text: "   \n" }, "empty"],
        ["whitespace with a file attached", { hasAttachments: true, text: "  " }, undefined],
        ["exactly the longest prompt", { text: "a".repeat(MAX_PROMPT_CHARS) }, undefined],
        ["one character past it", { text: "a".repeat(MAX_PROMPT_CHARS + 1) }, "tooLong"],
        ["a secret", { looksLikeSecret: () => true }, "secret"],
        ["a send already being made", { isBusy: true }, "busy"],
        ["empty before busy", { isBusy: true, text: "" }, "empty"],
        ["too long before a secret", { looksLikeSecret: () => true, text: "a".repeat(MAX_PROMPT_CHARS + 1) }, "tooLong"],
        ["a secret before busy", { isBusy: true, looksLikeSecret: () => true }, "secret"],
    ];

    it.each(cases)("%s", (_label, overrides, expected) => {
        expect(draftRefusal({ ...ok, ...overrides })).toBe(expected);
    });

    it("asks the secret check only of a draft that passed the others", () => {
        const asked: string[] = [];
        const spy = (text: string) => () => {
            asked.push(text);

            return false;
        };

        draftRefusal({ ...ok, looksLikeSecret: spy("empty"), text: " " });
        draftRefusal({ ...ok, looksLikeSecret: spy("long"), text: "a".repeat(MAX_PROMPT_CHARS + 1) });
        draftRefusal({ ...ok, looksLikeSecret: spy("fine") });

        expect(asked).toEqual(["fine"]);
    });
});

describe("sendRoute: where a draft that passed goes", () => {
    const cases: [string, Partial<RouteState>, SendRoute][] = [
        ["idle goes now", {}, "send"],
        ["a reply streaming queues", { isStreaming: true }, "queue"],
        ["a reply streaming offline still queues: the queue waits for the network", { isOffline: true, isStreaming: true }, "queue"],
        ["a reply streaming where there is no queue waits", { canQueue: false, isStreaming: true }, "wait"],
        ["offline and idle stays put", { isOffline: true }, "offline"],
        ["offline with no queue stays put, streaming or not", { canQueue: false, isOffline: true, isStreaming: true }, "offline"],
    ];

    it.each(cases)("%s", (_label, overrides, expected) => {
        expect(sendRoute({ ...idle, ...overrides })).toBe(expected);
    });
});
