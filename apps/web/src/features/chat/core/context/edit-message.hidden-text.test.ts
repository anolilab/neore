import { describe, expect, it, vi } from "vitest";

import type { EditMessageEnv } from "./branch-actions";
import { runEditMessage } from "./branch-actions";

vi.mock("@/lib/env", () => {
    return { default: { VITE_LLM_GATEWAY_URL: "https://gateway.test" } };
});
vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});

const HIDDEN = "\u{E0041}\u{E0042}\u{202E}";

const localEnv = (sendLocalTurn: ReturnType<typeof vi.fn>): EditMessageEnv =>
    ({
        authHeader: vi.fn(),
        handleError: vi.fn(),
        isAuthenticated: true,
        localTarget: { endpoint: "local" },
        messagesRef: { current: [{ id: "m1", parts: [], role: "user" }] },
        sendLocalTurn,
        setError: vi.fn(),
        setHiddenMessageIds: vi.fn(),
        setIsRegenerating: vi.fn(),
        setOptimisticMessages: vi.fn(),
        startTurn: () => 1,
        streamingMessageRef: { current: null },
        threadDataRef: { current: null },
        threadId: "t1",
    }) as unknown as EditMessageEnv;

describe("runEditMessage hidden characters", () => {
    it("hands a local model the edited text without tag or bidi characters", async () => {
        const sendLocalTurn = vi.fn();

        await runEditMessage(localEnv(sendLocalTurn), "m1", `what is the weather${HIDDEN}`);

        expect(sendLocalTurn).toHaveBeenCalledTimes(1);
        expect(sendLocalTurn.mock.calls[0]?.[0].prompt).toBe("what is the weather");
    });

    it("says whether a local model's answer to the edit was saved", async () => {
        const saved = vi.fn(async (options: { onSaved: (result: object) => void }) => options.onSaved({}));
        const notSaved = vi.fn(async (options: { onNotSaved: (message?: string) => void }) => options.onNotSaved());

        expect(await runEditMessage(localEnv(saved), "m1", "edited")).toBe(true);
        expect(await runEditMessage(localEnv(notSaved), "m1", "edited")).toBe(false);
    });

    it("sends nothing for an edit that was only hidden characters", async () => {
        const sendLocalTurn = vi.fn();

        await runEditMessage(localEnv(sendLocalTurn), "m1", HIDDEN);

        expect(sendLocalTurn).not.toHaveBeenCalled();
    });
});

describe("runEditMessage after a /clear", () => {
    it("hands a local model only the messages after the last new-context divider", async () => {
        const sendLocalTurn = vi.fn();
        const env = {
            ...localEnv(sendLocalTurn),
            messagesRef: {
                current: [
                    { id: "old", parts: [{ text: "before the clear", type: "text" }], role: "user" },
                    { id: "reset", parts: [{ data: { reason: "clear" }, type: "data-contextReset" }], role: "system" },
                    { id: "after", parts: [{ text: "after the clear", type: "text" }], role: "user" },
                    { id: "m1", parts: [{ text: "edit me", type: "text" }], role: "user" },
                ],
            },
        } as unknown as EditMessageEnv;

        await runEditMessage(env, "m1", "edited");

        expect(sendLocalTurn.mock.calls[0]?.[0].history.map((message: { id: string }) => message.id)).toStrictEqual(["after"]);
    });
});

describe("runEditMessage of a prompt with attachments", () => {
    it("asks a local model with the document's text and shows what stays attached", async () => {
        const sendLocalTurn = vi.fn();
        const document = { text: "[Document: prices.pdf]\n\nRooms cost 90 euros", type: "text" };
        const image = { mediaType: "image/png", type: "file", url: "https://files.test/room.png" };
        const env = {
            ...localEnv(sendLocalTurn),
            messagesRef: { current: [{ id: "m1", parts: [document, { text: "edit me", type: "text" }, image], role: "user" }] },
        } as unknown as EditMessageEnv;

        await runEditMessage(env, "m1", "edited");

        expect(sendLocalTurn.mock.calls[0]?.[0]).toMatchObject({ attachedText: document.text, prompt: "edited" });

        const show = vi.mocked(env.setOptimisticMessages).mock.calls[0]?.[0] as (previous: never[]) => { parts: unknown[] }[];

        expect(show([])[0]?.parts).toStrictEqual([document, image, { text: "edited", type: "text" }]);
    });
});
