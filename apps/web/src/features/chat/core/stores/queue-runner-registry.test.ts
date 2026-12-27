import { describe, expect, it } from "vitest";

import { isQueueRunnerMounted, registerQueueRunner } from "./queue-runner-registry";

describe("the mounted queue runners", () => {
    it("knows a chat while its composer is mounted, and forgets it once it is not", () => {
        expect(isQueueRunnerMounted("thread-r1")).toBe(false);

        const unregister = registerQueueRunner("thread-r1");

        expect(isQueueRunnerMounted("thread-r1")).toBe(true);
        expect(isQueueRunnerMounted("thread-r2")).toBe(false);

        unregister();

        expect(isQueueRunnerMounted("thread-r1")).toBe(false);
    });

    it("counts a chat mounted twice: one composer leaving does not hand the chat to the tab-wide sender", () => {
        const first = registerQueueRunner("thread-r3");
        const second = registerQueueRunner("thread-r3");

        first();

        expect(isQueueRunnerMounted("thread-r3")).toBe(true);

        second();

        expect(isQueueRunnerMounted("thread-r3")).toBe(false);
    });
});
