// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { ScopedCache } from "@/offline/cache";

import { returnedPrompts } from "./returned-prompts";
import { unsentKeeper } from "./unsent-keeper";
import { useDraftSource } from "./use-draft-source";
import type { SavedDraftSource } from "./use-saved-draft";

const Probe = ({ onSource, options }: { onSource: (source: SavedDraftSource | undefined) => void; options: Parameters<typeof useDraftSource>[0] }) => {
    const source = useDraftSource(options);

    useEffect(() => {
        onSource(source);
    }, [onSource, source]);

    return null;
};

/** The draft source of a chat's box, as the screen gets it. */
const sourceOf = (chatKey: string, threadId: string | undefined, saveDraft: ScopedCache["saveDraft"] = async () => {}): SavedDraftSource => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

    const cache = { loadDraft: async () => undefined, saveDraft } as unknown as ScopedCache;
    const sources: (SavedDraftSource | undefined)[] = [];

    act(() =>
        createRoot(document.createElement("div")).render(
            <Probe
                onSource={(source) => {
                    sources.push(source);
                }}
                options={{ cache, chatKey, isRefused: { current: false }, isUnsaved: false, threadId }}
            />,
        ));

    return sources.at(-1) as SavedDraftSource;
};

afterEach(() => {
    returnedPrompts.clear();
});

describe(useDraftSource, () => {
    it("takes the words of a new chat's message, left by an earlier run, for no draft of the next new chat", () => {
        returnedPrompts.beginSending("new:earlier-1", { clientMessageId: "a", prompt: "Plan the trip" });

        expect(sourceOf("new:now-1", undefined).isDuplicate("Plan the trip ")).toBe(true);
        expect(sourceOf("new:now-1", undefined).isDuplicate("Something else")).toBe(false);
        // A chat that has its thread has a box of its own.
        expect(sourceOf("t1", "t1").isDuplicate("Plan the trip")).toBe(false);
    });

    it("removes the draft of a message only once the message is on the phone", async () => {
        const steps: string[] = [];
        const written = Promise.withResolvers<undefined>();
        const { stop } = unsentKeeper.bind(
            Promise.resolve({
                loadUnsentPrompts: async () => [],
                saveUnsentPrompts: async () => {
                    await written.promise;
                    steps.push("message");
                },
            }),
        );

        returnedPrompts.beginSending("t1", { clientMessageId: "a", prompt: "Fix the build" });

        const removed = sourceOf("t1", "t1", async () => {
            steps.push("draft");
        }).storage.save("t1", undefined);

        written.resolve(undefined);
        await removed;
        stop();

        expect(steps).toStrictEqual(["message", "draft"]);
    });
});
