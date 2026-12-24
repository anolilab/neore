import { beforeEach, describe, expect, it } from "vitest";

import {
    clearComposerDrafts,
    clearDraftsForSessionSwitch,
    draftGeneration,
    peekParkedModelState,
    peekWorkerDraft,
    saveParkedModelState,
    saveWorkerDraft,
} from "./composer-drafts";

beforeEach(() => {
    clearComposerDrafts();
});

describe("clearing the parked state of a session (#5, #7)", () => {
    it("drops the parked model choices and the worker drafts, and moves the generation on", () => {
        saveParkedModelState("thread-a", { userChangedMode: false, userChangedModel: false });
        saveWorkerDraft("worker-1", "half a message");

        const before = draftGeneration();

        clearComposerDrafts();

        expect(peekParkedModelState("thread-a")).toBeUndefined();
        expect(peekWorkerDraft("worker-1")).toBeUndefined();
        expect(draftGeneration()).toBe(before + 1);
    });
});

describe("worker drafts (#11)", () => {
    it("keeps the text of a worker until it is emptied", () => {
        saveWorkerDraft("worker-1", "half a message");

        expect(peekWorkerDraft("worker-1")).toBe("half a message");

        saveWorkerDraft("worker-1", "");

        expect(peekWorkerDraft("worker-1")).toBeUndefined();
    });
});

describe("an account switch", () => {
    const keys = (): string[] =>
        Object.keys(localStorage)
            .filter((key) => key.startsWith("neore-draft:") || key.startsWith("neore-recent-searches:"))
            .toSorted((left, right) => left.localeCompare(right));

    beforeEach(() => {
        localStorage.clear();
        localStorage.setItem("neore-draft:alice:thread-a", "{}");
        localStorage.setItem("neore-draft:bob:thread-b", "{}");
        localStorage.setItem("neore-recent-searches:alice", "[]");
        localStorage.setItem("neore-recent-searches:bob", "[]");
    });

    it("removes only the departing account's drafts and past searches, once the switch has gone through", () => {
        clearDraftsForSessionSwitch("before", "alice");

        expect(keys()).toStrictEqual(["neore-draft:alice:thread-a", "neore-draft:bob:thread-b", "neore-recent-searches:alice", "neore-recent-searches:bob"]);

        clearDraftsForSessionSwitch("after", "alice");

        expect(keys()).toStrictEqual(["neore-draft:bob:thread-b", "neore-recent-searches:bob"]);
    });

    it("removes every account's drafts and past searches as the switch starts when the departing account is unknown", () => {
        clearDraftsForSessionSwitch("before", undefined);
        clearDraftsForSessionSwitch("after", undefined);

        expect(keys()).toStrictEqual([]);
    });
});
