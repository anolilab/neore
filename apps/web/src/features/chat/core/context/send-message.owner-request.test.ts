// @vitest-environment jsdom

/**
 * A collaborator's send is refused while the owner has a request open that only they can answer (`OWNER_REQUEST_OPEN`, 409):
 * nothing was saved, so the text returns to the composer under a warning, and it is neither reported as a failure nor sent again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "../stores/chat-ui-store";
import { runSendMessage } from "./send-message";

const { showWarning } = vi.hoisted(() => {
    return { showWarning: vi.fn() };
});

vi.mock("@/lib/toast", () => {
    return { showWarning };
});
vi.mock("@/lib/env", () => {
    return { default: { VITE_LLM_GATEWAY_URL: "https://gateway.test" } };
});
vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});
vi.mock("@neore/client-runtime", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@neore/client-runtime")>()), withUnlockProofBody: (body: unknown) => body };
});

const env = () => {
    return {
        authGate: { isReady: () => true, set: vi.fn(), wait: vi.fn() },
        authHeader: () => {
            return {};
        },
        crpc: {
            chat: {
                goals: {
                    functions: {
                        getPinnedGoal: {
                            queryOptions: () => {
                                return { queryFn: async () => null, queryKey: ["pin"] };
                            },
                        },
                    },
                },
            },
        },
        defaultLanguage: "en",
        getChangedSettings: () => null,
        getPendingSettingsFromStore: () => null,
        handleError: vi.fn(),
        isAuthenticated: true,
        isMountedRef: { current: true },
        kickOffMedia: vi.fn(),
        localTarget: undefined,
        messagesRef: { current: [] },
        model: "m",
        navigate: vi.fn(),
        newChatsTemporary: false,
        pinnedGoalAllowed: true,
        queryClient: { ensureQueryData: async () => null },
        refetchSession: vi.fn(),
        sendLocalTurn: vi.fn(),
        setError: vi.fn(),
        setGatewayInfo: vi.fn(),
        setIsRegenerating: vi.fn(),
        setOptimisticMessages: vi.fn(),
        setTransitioningMessage: vi.fn(),
        startTurn: () => 1,
        streamingMessageRef: { current: null },
        texts: {
            bannedContent: () => "banned",
            guestNoteNotLocal: () => "hosted only",
            localTextOnly: () => "text only",
            ownerRequestOpen: () => "owner request open",
            pageNotesRefused: () => "page notes refused",
            paused: () => "paused",

            sessionNotReady: () => "no session",
        },
        threadDataRef: { current: undefined },
        threadId: "t1",
        turnRef: { current: 1 },
    };
};

describe("a send refused while the owner has a request open", () => {
    beforeEach(() => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Response.json({ code: "OWNER_REQUEST_OPEN", error: "OWNER_REQUEST_OPEN", message: "The owner has a request open." }, { status: 409 }),
            ),
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        showWarning.mockClear();
    });

    it("warns, hands the text back to the composer and reports no failure", async () => {
        const environment = env();

        const attachment = {
            file: new File(["notes"], "notes.txt"),
            fileId: "file-1",
            id: "a1",
            name: "notes.txt",
            status: "complete",
            type: "document",
        } as const;

        useChatUIStore.getState().setComposerText("hello");
        useChatUIStore.setState({ composerAttachments: [attachment] });

        const outcome = await runSendMessage(environment as never, "hello", [attachment]);

        expect(showWarning).toHaveBeenCalledWith("owner request open");
        expect(useChatUIStore.getState().composerText).toBe("hello");
        // The send cleared the composer with its files: they come back with the text.
        expect(useChatUIStore.getState().composerAttachments).toStrictEqual([attachment]);
        expect(environment.handleError).not.toHaveBeenCalled();
        expect(environment.setIsRegenerating).toHaveBeenLastCalledWith(false);
        expect(outcome.refused).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});

describe("a standalone send", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        showWarning.mockClear();
    });

    it.each([200, 409])("leaves the draft and its files alone and sends the text alone (answer %i)", async (status) => {
        const sent = vi.fn(async (_url: string, _init: { body: string }) =>
            Response.json(status === 200 ? { gatewayUrl: "https://gateway.test" } : { error: "OWNER_REQUEST_OPEN" }, { status }),
        );

        vi.stubGlobal("fetch", sent);

        const attachment = { file: new File(["notes"], "notes.txt"), fileId: "file-1", id: "a1", name: "notes.txt", status: "complete", type: "document" };

        useChatUIStore.getState().setComposerText("an unrelated draft");
        useChatUIStore.setState({ composerAttachments: [attachment as never] });

        await runSendMessage(env() as never, "the stopped prompt", undefined, { clientMessageId: "rerun-1", model: "switched", standalone: true });

        expect(useChatUIStore.getState().composerText).toBe("an unrelated draft");
        expect(useChatUIStore.getState().composerAttachments).toStrictEqual([attachment]);
        expect(JSON.parse(sent.mock.calls[0]?.[1].body as string)).toMatchObject({
            clientMessageId: "rerun-1",
            mode: "text",
            model: "switched",
            prompt: "the stopped prompt",
        });
    });

    it("sends the model it names on a thread a switch moved to it, whatever the composer holds", async () => {
        const sent = vi.fn(async (_url: string, _init: { body: string }) => Response.json({ gatewayUrl: "https://gateway.test" }));

        vi.stubGlobal("fetch", sent);

        // `model` is the composer's pick ("m"); the switch set the thread's agent to another one.
        const environment = { ...env(), threadDataRef: { current: { activeAgent: { kind: "model", model: "switched" } } } };

        await runSendMessage(environment as never, "the stopped prompt", undefined, { model: "switched", standalone: true });

        expect(JSON.parse(sent.mock.calls[0]?.[1].body as string)).toMatchObject({ model: "switched" });
    });
});
