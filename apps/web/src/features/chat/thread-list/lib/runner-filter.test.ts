import { describe, expect, it } from "vitest";

import { CLOUD_RUNNER, matchesRunner } from "./runner-filter";

const cloudChat = { threadId: "a" };
const laptopChat = { runner: "host", threadId: "b" };
const serverChat = { runner: "host", threadId: "c" };

describe("matchesRunner", () => {
    it("lets every chat through with no filter, and splits cloud from computers", () => {
        expect([cloudChat, laptopChat].filter((chat) => matchesRunner(chat, {}))).toHaveLength(2);
        expect([cloudChat, laptopChat].filter((chat) => matchesRunner(chat, { filter: CLOUD_RUNNER }))).toEqual([cloudChat]);
    });

    it("keeps one computer's chats, and any computer's while that list is on its way", () => {
        const all = [cloudChat, laptopChat, serverChat];

        expect(all.filter((chat) => matchesRunner(chat, { filter: "laptop", threadIds: new Set(["b"]) }))).toEqual([laptopChat]);
        expect(all.filter((chat) => matchesRunner(chat, { filter: "laptop" }))).toEqual([laptopChat, serverChat]);
    });
});
