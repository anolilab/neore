import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isSendStarting } from "../utils/send-in-flight";
import type { ReloadMessageEnv } from "./branch-actions";
import { runReloadMessage } from "./branch-actions";

vi.mock("@/lib/env", () => {
    return { default: { VITE_LLM_GATEWAY_URL: "https://gateway.test" } };
});
vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});

const messages = [
    { id: "u1", parts: [], role: "user", text: "draw it again" },
    { id: "a1", parts: [], role: "assistant", status: "success" },
];

const kickOffMedia = vi.fn();
const handleError = vi.fn();

const env = (): ReloadMessageEnv =>
    ({
        authHeader: () => {
            return {};
        },
        defaultLanguage: "en",
        getChangedSettings: () => null,
        handleError,
        isAuthenticated: true,
        kickOffMedia,
        localTarget: undefined,
        messagesRef: { current: messages },
        model: "image-model",
        sendLocalTurn: vi.fn(),
        setError: vi.fn(),
        setGatewayInfo: vi.fn(),
        setHiddenMessageIds: vi.fn(),
        setIsRegenerating: vi.fn(),
        startTurn: () => 1,
        streamingMessageRef: { current: null },
        threadDataRef: { current: null },
        threadId: "t-regenerate",
        turnRef: { current: 1 },
    }) as unknown as ReloadMessageEnv;

const mediaAnswer = () =>
    Response.json({ contentType: "image", messageId: "m1", streamingConfig: { contentType: "image", model: "image-model" }, threadId: "t-regenerate" });

describe("a regenerate of a media reply is a send that has begun", () => {
    beforeEach(() => {
        kickOffMedia.mockClear();
        handleError.mockClear();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("holds what waits for the chat's sends through its request, and lets go once the media run is kicked off", async () => {
        const answer = Promise.withResolvers<Response>();

        vi.stubGlobal(
            "fetch",
            vi.fn(async () => await answer.promise),
        );

        const run = runReloadMessage(env(), "a1");

        await vi.waitFor(() => {
            expect(isSendStarting("t-regenerate")).toBe(true);
        });

        answer.resolve(mediaAnswer());
        await run;

        expect(kickOffMedia).toHaveBeenCalledTimes(1);
        expect(isSendStarting("t-regenerate")).toBe(false);
    });

    it("lets go when the request fails", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("network down");
            }),
        );

        await runReloadMessage(env(), "a1");

        expect(handleError).toHaveBeenCalledTimes(1);
        expect(isSendStarting("t-regenerate")).toBe(false);
    });
});
