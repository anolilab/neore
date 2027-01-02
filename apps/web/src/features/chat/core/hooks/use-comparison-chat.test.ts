import { forgetAllUnlockProofs, rememberUnlockProof } from "@neore/client-runtime";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { samplePageNote } from "@/features/chat/core/utils/page-note.test-kit";

import { peekComposerDraft, saveComposerDraft } from "../../split/composer-drafts";
import type { PendingAttachment } from "../stores/chat-ui-store";
import { useChatUIStore } from "../stores/chat-ui-store";
import { useModelStore } from "../stores/model-store";
import useComparisonChat from "./use-comparison-chat";

const settings = { newChatsTemporary: false };
const mutations: { args: Record<string, unknown>; name: string }[] = [];
// Holds the comparison link write open (or fails it) so a test can see what the column's first request waits for.
const linkGate: { pending?: Promise<void> } = {};
// Makes one link write fail: asked for each, answers whether this one throws.
const mutationFailure: { createThread?: () => boolean; once?: () => boolean } = {};

const harness = vi.hoisted(() => {
    return { navigate: vi.fn(async () => {}), session: { userId: undefined as string | undefined }, showError: vi.fn() };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { message: strings.join("") };
        },
        plural: () => "",
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { message?: string }) => descriptor.message, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: harness.session.userId ? { user: { id: harness.session.userId } } : undefined };
        },
    };
});

vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [{ filterCapabilities: ["text"], id: "model-a", name: "Model A" }] };
});

vi.mock("@/lib/toast", () => {
    return { showError: harness.showError };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: settings };
        },
    };
});

vi.mock("@/hooks/use-gateway-models", () => {
    return {
        useGatewayModels: () => [
            { filterCapabilities: ["reasoning"], id: "model-a" },
            { filterCapabilities: ["text"], id: "model-b" },
            { filterCapabilities: ["effort_control"], id: "model-c" },
        ],
    };
});

vi.mock("@/lib/env", () => {
    return {
        default: { VITE_LLM_GATEWAY_URL: "https://gateway.test" },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    functions: {
                        createThread: {
                            mutationOptions: () => {
                                return { name: "createThread" };
                            },
                        },
                        createThreadRelationshipPublic: {
                            mutationOptions: () => {
                                return { name: "createThreadRelationshipPublic" };
                            },
                        },
                        softDeleteThread: {
                            mutationOptions: () => {
                                return { name: "softDeleteThread" };
                            },
                        },
                    },
                },
            };
        },
        useLunora: () => {
            return { getAuthToken: () => "token" };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: (options: { name: string }) => {
            return {
                mutateAsync: async (args: Record<string, unknown>) => {
                    mutations.push({ args, name: options.name });

                    if (options.name === "createThreadRelationshipPublic") {
                        await linkGate.pending;

                        if (mutationFailure.once?.()) {
                            throw new Error("link refused");
                        }
                    }

                    if (options.name === "createThread" && mutationFailure.createThread?.()) {
                        throw new Error("create refused");
                    }

                    return options.name === "createThread" ? `thread-${mutations.length}` : undefined;
                },
            };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        useNavigate: () => harness.navigate,
    };
});

const createdThreads = () => mutations.filter((entry) => entry.name === "createThread").map((entry) => entry.args);

beforeEach(() => {
    vi.clearAllMocks();
    mutationFailure.once = undefined;
    mutationFailure.createThread = undefined;
    mutations.length = 0;
    useChatUIStore.getState().clearComposer();
    saveComposerDraft("thread-1", {});
    linkGate.pending = undefined;
    vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ streamId: "stream" }, { status: 200 })),
    );
    useModelStore.getState().setPendingSettings(undefined);
});

describe("useComparisonChat temporary choice", () => {
    it("creates a new comparison, its parent and both children, as temporary when the setting is on", async () => {
        settings.newChatsTemporary = true;
        useModelStore.getState().setPendingSettings({ retentionHours: 12 });

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt" }));

        await act(async () => {
            await result.current.sendComparisonMessage("hi", ["model-a", "model-b"]);
        });

        expect(createdThreads()).toHaveLength(3);

        for (const args of createdThreads()) {
            expect(args).toMatchObject({ retentionHours: 12, temporary: true });
        }
    });

    it("creates them permanent when the setting is off", async () => {
        settings.newChatsTemporary = false;

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt" }));

        await act(async () => {
            await result.current.sendComparisonMessage("hi", ["model-a", "model-b"]);
        });

        expect(createdThreads()).toHaveLength(3);

        for (const args of createdThreads()) {
            expect(args).not.toHaveProperty("temporary");
        }
    });

    it("adds children to an existing comparison permanently, whatever the setting", async () => {
        settings.newChatsTemporary = true;

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt", parentThreadId: "parent" }));

        await act(async () => {
            await result.current.sendComparisonMessage("hi", ["model-a", "model-b"]);
        });

        expect(createdThreads()).toHaveLength(2);

        for (const args of createdThreads()) {
            expect(args).not.toHaveProperty("temporary");
        }
    });
});

describe("useComparisonChat follow-ups to existing children", () => {
    it("sends each locked child its own unlock proof, and sends none to an open child", async () => {
        rememberUnlockProof("child-locked", "proof-child", Date.now() + 60_000);

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt", parentThreadId: "parent" }));

        await act(async () => {
            await result.current.sendToExistingChildren("follow-up", [
                { model: "model-a", threadId: "child-locked" },
                { model: "model-b", threadId: "child-open" },
            ]);
        });

        const bodies = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
        const locked = bodies.find((body) => body.threadId === "child-locked");
        const open = bodies.find((body) => body.threadId === "child-open");

        expect(locked).toMatchObject({ prompt: "follow-up", unlockProof: "proof-child" });
        expect(open).toBeDefined();
        expect(open).not.toHaveProperty("unlockProof");

        forgetAllUnlockProofs();
    });
});

describe("useComparisonChat reasoning effort", () => {
    const sentBodies = () => vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);

    it("gives the pending effort only to the child whose model reasons, on creation", async () => {
        useModelStore.getState().setPendingSettings({ reasoningEffort: 75 });

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt" }));

        await act(async () => {
            await result.current.sendComparisonMessage("hi", ["model-a", "model-b"]);
        });

        const children = createdThreads().filter((args) => args.model !== "unknown" && args.branchName === args.model);

        expect(children.find((args) => args.model === "model-a")).toMatchObject({ reasoningEffort: 75 });
        expect(children.find((args) => args.model === "model-b")?.reasoningEffort).toBeUndefined();
        expect(sentBodies().find((body) => body.model === "model-a")).toMatchObject({ reasoningEffort: 75 });
        expect(sentBodies().find((body) => body.model === "model-b")?.reasoningEffort).toBeUndefined();
    });

    it("gives the comparison parent the effort its reasoning children got, and none when no child reasons", async () => {
        useModelStore.getState().setPendingSettings({ reasoningEffort: 75 });

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt" }));

        await act(async () => {
            await result.current.sendComparisonMessage("hi", ["model-a", "model-b"]);
        });

        expect(createdThreads().find((args) => args.multiChat === true)).toMatchObject({ reasoningEffort: 75 });

        mutations.length = 0;
        useModelStore.getState().setPendingSettings({ reasoningEffort: 75 });

        const { result: secondResult } = renderHook(() => useComparisonChat({ jwtToken: "jwt" }));

        await act(async () => {
            await secondResult.current.sendComparisonMessage("hi", ["model-b", "model-b"]);
        });

        expect(createdThreads().find((args) => args.multiChat === true)?.reasoningEffort).toBeUndefined();
    });

    it("keeps the pending effort for a model that only advertises effort control", async () => {
        useModelStore.getState().setPendingSettings({ reasoningEffort: 50 });

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt", parentThreadId: "parent" }));

        await act(async () => {
            await result.current.sendToExistingChildren("again", [
                { model: "model-c", threadId: "child-c" },
                { model: "model-b", threadId: "child-b" },
            ]);
        });

        expect(sentBodies().find((body) => body.threadId === "child-c")).toMatchObject({ reasoningEffort: 50 });
        expect(sentBodies().find((body) => body.threadId === "child-b")?.reasoningEffort).toBeUndefined();
    });

    it("does the same for a follow-up to existing children", async () => {
        useModelStore.getState().setPendingSettings({ reasoningEffort: 25 });

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt", parentThreadId: "parent" }));

        await act(async () => {
            await result.current.sendToExistingChildren("again", [
                { model: "model-a", threadId: "child-a" },
                { model: "model-b", threadId: "child-b" },
            ]);
        });

        expect(sentBodies().find((body) => body.threadId === "child-a")).toMatchObject({ reasoningEffort: 25 });
        expect(sentBodies().find((body) => body.threadId === "child-b")?.reasoningEffort).toBeUndefined();
    });
});

describe("useComparisonChat link before the first reply", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("writes the comparison link before the column's first request goes out", async () => {
        vi.useFakeTimers();
        // The link write stays open until the timer fires.
        linkGate.pending = new Promise<void>((resolve) => {
            setTimeout(resolve, 1000);
        });

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt", parentThreadId: "parent" }));
        let sending: Promise<unknown> = Promise.resolve();

        act(() => {
            sending = result.current.sendComparisonMessage("hi", ["model-a", "model-b"]);
        });

        await vi.advanceTimersByTimeAsync(500);
        expect(mutations.some((entry) => entry.name === "createThreadRelationshipPublic")).toBe(true);
        // The link write has begun and is still open: no column request may have gone out yet.
        expect(fetch).not.toHaveBeenCalled();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1000);
            await sending;
        });

        expect(fetch).toHaveBeenCalled();
    });

    it("sends no request for a column whose link could not be written", async () => {
        linkGate.pending = Promise.reject(new Error("link refused"));
        linkGate.pending.catch(() => {});

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt", parentThreadId: "parent" }));

        await act(async () => {
            await result.current.sendComparisonMessage("hi", ["model-a", "model-b"]).catch(() => {});
        });

        expect(fetch).not.toHaveBeenCalled();
    });
});

describe("useComparisonChat not-typed mark", () => {
    const bodies = (): Record<string, unknown>[] =>
        vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit | undefined)?.body)) as Record<string, unknown>);

    it("sends a voice note's words to every column, new and existing", async () => {
        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt" }));
        const note = {
            file: new File([], "voice-note.wav"),
            fileId: "f1",
            id: "a1",
            name: "voice-note.wav",
            status: "complete",
            type: "file",
            voiceNote: { transcript: "Move it" },
        } as const;

        await act(async () => {
            await result.current.sendComparisonMessage("", ["model-a", "model-b"], [note]);
            await result.current.sendToExistingChildren("", [{ model: "model-a", threadId: "child-1" }], [note]);
        });

        expect(bodies().map((body) => [body.fileIds, body.voiceTranscript])).toStrictEqual([
            [["f1"], "Move it"],
            [["f1"], "Move it"],
            [["f1"], "Move it"],
        ]);
    });

    it("sends a page note's words to every column, new and existing", async () => {
        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt" }));
        const noted = {
            file: new File([], "page-note-1.jpg"),
            fileId: "f1",
            id: "a1",
            name: "page-note-1.jpg",
            pageNote: samplePageNote(1),
            status: "complete",
            type: "image",
        } as const;

        await act(async () => {
            await result.current.sendComparisonMessage("1. Wrong colour", ["model-a", "model-b"], [noted]);
            await result.current.sendToExistingChildren("1. Wrong colour", [{ model: "model-a", threadId: "child-1" }], [noted]);
        });

        expect(bodies().map((body) => (body.pageContext as { url?: string } | undefined)?.url)).toStrictEqual([
            "https://shop.example/cart",
            "https://shop.example/cart",
            "https://shop.example/cart",
        ]);
    });

    it("names the draft's origin in every column's request, and nothing for the owner's own words", async () => {
        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt" }));

        await act(async () => {
            await result.current.sendComparisonMessage("from a link", ["model-a", "model-b"], undefined, "promptLink");
        });

        expect(bodies().map((body) => body.draftFrom)).toStrictEqual(["promptLink", "promptLink"]);

        vi.mocked(fetch).mockClear();

        await act(async () => {
            await result.current.sendToExistingChildren("a follow-up", [{ model: "model-a", threadId: "child-a" }], undefined, "shellLink");
            await result.current.sendToExistingChildren("my own words", [{ model: "model-a", threadId: "child-a" }]);
        });

        expect(bodies()[0]).toMatchObject({ draftFrom: "shellLink" });
        expect(bodies()[1]).not.toHaveProperty("draftFrom");
    });
});

describe("useComparisonChat first send refused by a child", () => {
    const answerBy = (refusals: Record<string, () => Response>) => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: string, init: RequestInit) => {
                const { model } = JSON.parse(String(init.body)) as { model: string };

                return refusals[model]?.() ?? Response.json({ streamId: "stream" });
            }),
        );
    };
    const send = async (draftFrom?: "promptLink", attachments: PendingAttachment[] = []) => {
        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt" }));

        useChatUIStore.getState().setComposerText("compare these");

        await act(async () => {
            await result.current.sendComparisonMessage("compare these", ["model-a", "model-b"], attachments, draftFrom);
        });

        return result;
    };
    // The parent is the first thread the mocked mutation creates.
    const parentDraft = () => peekComposerDraft("thread-1");
    const deletedIds = () => mutations.filter((entry) => entry.name === "softDeleteThread").map((entry) => entry.args.threadId);

    beforeEach(() => {
        harness.session.userId = undefined;
        harness.navigate.mockImplementation(async () => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("clears the composer and shows nothing when every model took it", async () => {
        answerBy({});
        await send();
        // The hand-over is asynchronous: give it the chance it would need before saying nothing arrived.
        await new Promise((resolve) => {
            setTimeout(resolve, 20);
        });

        expect(harness.navigate).toHaveBeenCalledWith({ params: { threadId: "thread-1" }, to: "/chat/$threadId" });
        expect(harness.showError).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("");
        expect(parentDraft()).toBeUndefined();
    });

    it("names the refused model, goes to the parent and hands the draft to the parent's composer", async () => {
        answerBy({ "model-b": () => Response.json({ error: "PAUSED" }, { status: 409 }) });
        await send("promptLink");

        expect(harness.showError).toHaveBeenCalledOnce();
        expect(String(harness.showError.mock.calls[0]?.[0])).toBe(
            "Not sent to model-b. This is paused, so nothing new starts. Your message is still in the composer. Sending again also repeats the message for the models that already got it.",
        );
        expect(harness.navigate).toHaveBeenCalledWith({ params: { threadId: "thread-1" }, to: "/chat/$threadId" });
        await vi.waitFor(() => expect(parentDraft()).toMatchObject({ composerDraftFrom: "promptLink", composerText: "compare these" }));
    });

    it("names every model when all refused, without the partial note", async () => {
        const banned = () => Response.json({ error: "BANNED_CONTENT" }, { status: 400 });

        answerBy({ "model-a": banned, "model-b": banned });
        await send();

        expect(String(harness.showError.mock.calls[0]?.[0])).toBe(
            "Not sent to Model A and model-b. Your message contains inappropriate content that cannot be sent.",
        );
        await vi.waitFor(() => expect(parentDraft()?.composerText).toBe("compare these"));
    });

    it("counts a request that throws as refused", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new TypeError("Failed to fetch");
            }),
        );
        await send();

        expect(String(harness.showError.mock.calls[0]?.[0])).toContain("Not sent to Model A and model-b. Connection error.");
        await vi.waitFor(() => expect(parentDraft()?.composerText).toBe("compare these"));
    });

    it("keeps the draft and shows an error when a thread cannot be created", async () => {
        answerBy({});
        linkGate.pending = Promise.reject(new Error("link refused"));
        linkGate.pending.catch(() => {});
        await send();

        expect(harness.navigate).not.toHaveBeenCalled();
        expect(harness.showError).toHaveBeenCalledOnce();
        expect(useChatUIStore.getState().composerText).toBe("compare these");
        expect(parentDraft()).toBeUndefined();
    });

    it("settles and keeps the draft when the navigation never resolves", async () => {
        answerBy({ "model-b": () => Response.json({ error: "PAUSED" }, { status: 409 }) });
        harness.navigate.mockImplementation(() => new Promise<void>(() => {}));
        await send();

        expect(harness.showError).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(parentDraft()?.composerText).toBe("compare these"));
        expect(useChatUIStore.getState().composerText).toBe("");
    });

    it("hands a signed-in person's draft, mark and files to the parent's stored draft", async () => {
        harness.session.userId = "user-1";
        answerBy({ "model-b": () => Response.json({ error: "PAUSED" }, { status: 409 }) });

        const file = { file: new File([""], "a.png"), fileId: "file-1", id: "att-1", name: "a.png", status: "complete", type: "image" } as PendingAttachment;

        await send("promptLink", [file]);

        await vi.waitFor(() => expect(parentDraft()?.composerText).toBe("compare these"));
        expect(parentDraft()).toMatchObject({ composerDraftFrom: "promptLink" });
        expect(parentDraft()?.composerAttachments.map((attachment) => attachment.fileId)).toStrictEqual(["file-1"]);
        expect(localStorage.getItem("neore-draft:user-1:thread-1")).not.toBeNull();
    });

    it("names a column whose link could not be written, and hands over no draft when the others took it", async () => {
        answerBy({});

        let links = 0;

        // The second child's link write fails; the first child's goes through.
        mutationFailure.once = () => {
            links += 1;

            return links === 2;
        };
        await send();

        expect(harness.navigate).toHaveBeenCalledOnce();
        expect(String(harness.showError.mock.calls[0]?.[0])).toBe("model-b could not be added to the comparison.");
        expect(useChatUIStore.getState().composerText).toBe("");
        await new Promise((resolve) => {
            setTimeout(resolve, 20);
        });
        // A resend from the parent reaches only the linked column, so the draft is not handed over.
        expect(parentDraft()).toBeUndefined();
        // The thread made for the column whose link failed stays: the link may have been saved.
        expect(deletedIds()).toStrictEqual([]);
    });

    it("names both groups and hands the draft over when one column was refused and another was never added", async () => {
        const paused = () => Response.json({ error: "PAUSED" }, { status: 409 });

        answerBy({ "model-a": paused });

        let links = 0;

        mutationFailure.once = () => {
            links += 1;

            return links === 2;
        };
        await send();

        // No "sending again repeats it" note: the only column that joined is the one that refused.
        expect(String(harness.showError.mock.calls[0]?.[0])).toBe(
            "Not sent to Model A. This is paused, so nothing new starts. Your message is still in the composer. model-b could not be added to the comparison.",
        );
        await vi.waitFor(() => expect(parentDraft()?.composerText).toBe("compare these"));
    });

    it("removes the parent this send made, keeps the draft and does not navigate when no column was created", async () => {
        answerBy({});
        mutationFailure.once = () => true;
        await send();

        expect(harness.navigate).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("compare these");
        // Only the parent this send made; the children whose links failed stay.
        expect(deletedIds()).toStrictEqual(["thread-1"]);
        expect(parentDraft()).toBeUndefined();
    });

    it("never removes a parent that was there before", async () => {
        answerBy({});
        mutationFailure.once = () => true;

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt", parentThreadId: "existing" }));

        useChatUIStore.getState().setComposerText("compare these");
        await act(async () => {
            await result.current.sendComparisonMessage("compare these", ["model-a", "model-b"]);
        });

        // The parent from props stays.
        expect(deletedIds()).toStrictEqual([]);
        expect(useChatUIStore.getState().composerText).toBe("compare these");
        expect(harness.navigate).not.toHaveBeenCalled();
    });

    it("names a column whose thread could not be created, and trashes nothing for it", async () => {
        answerBy({});

        let creates = 0;

        // The parent is the first create; the second child's thread (the third create) fails.
        mutationFailure.createThread = () => {
            creates += 1;

            return creates === 3;
        };
        await send();

        expect(harness.navigate).toHaveBeenCalledOnce();
        expect(String(harness.showError.mock.calls[0]?.[0])).toBe("model-b could not be added to the comparison.");
        expect(deletedIds()).toStrictEqual([]);
    });

    it("never removes a parent kept in the hook's state from an earlier send", async () => {
        answerBy({});

        const { result } = renderHook(() => useComparisonChat({ jwtToken: "jwt" }));

        await act(async () => {
            await result.current.sendComparisonMessage("first", ["model-a", "model-b"]);
        });
        mutationFailure.once = () => true;
        useChatUIStore.getState().setComposerText("second");
        await act(async () => {
            await result.current.sendComparisonMessage("second", ["model-a", "model-b"]);
        });

        expect(deletedIds()).not.toContain("thread-1");
        expect(useChatUIStore.getState().composerText).toBe("second");
    });
});
