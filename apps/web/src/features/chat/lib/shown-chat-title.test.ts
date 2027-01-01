import { DEFAULT_THREAD_TITLE } from "@neore/ai/constants";
import { describe, expect, it } from "vitest";

import shownChatTitle from "./shown-chat-title";

describe(shownChatTitle, () => {
    it.each([
        ["the stored default", DEFAULT_THREAD_TITLE, "Neuer Chat"],
        ["a title of its own", "Trip to Rome", "Trip to Rome"],
        ["a title that only begins with the default", `${DEFAULT_THREAD_TITLE} ideas`, `${DEFAULT_THREAD_TITLE} ideas`],
        ["no title", undefined, undefined],
    ])("shows %s", (_case, stored, shown) => {
        expect(shownChatTitle(stored, "Neuer Chat")).toBe(shown);
    });
});
