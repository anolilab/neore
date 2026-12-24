/**
 * A draft that looks like a secret is held once before it is sent: the notice under the input offers to save it, remove it or send
 * it anyway. The check runs in the browser, behind the `composer-secret-guard` flag, and the notice never shows the value.
 */
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode, Ref } from "react";
import { useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";

import type { ComposerInputAreaRef } from "./composer-input-area";

const harness = vi.hoisted(() => {
    return {
        /** The `composer-secret-attach` flag; the guard's own flag is `flag`. */
        attachFlag: false as boolean | undefined,
        flag: true as boolean | undefined,
        /** While set, a save fails with it. */
        fail: null as Error | null,
        /** While set, a save does not answer until it resolves. */
        hold: null as Promise<void> | null,
        /** What the attach dialog sent to `saveComposerSecret`. */
        saves: [] as unknown[],
        followUpSteer: false,
        isStreaming: false,
        openSettings: vi.fn(),
        /** The runner's report: `steer` gives the composer its steer control. */
        runner: null as unknown,
        sendMessage: vi.fn(async () => undefined),
        showError: vi.fn(),
        showInfo: vi.fn(),
        sseStreamState: null as string | null,
        threadId: undefined as string | undefined,
    };
});

vi.mock("@/features/connection/hooks/use-connection", () => {
    return { useConnectionView: () => "online" };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/lib/analytics/posthog-client", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("@/lib/analytics/posthog-client")>()),
        useFeatureFlagEnabled: (name: string) => (name === "composer-secret-attach" ? harness.attachFlag : harness.flag),
    };
});

vi.mock("@/components/settings/settings-link", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/components/settings/settings-link")>()), useOpenSettings: () => harness.openSettings };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-1" } }, isPending: false };
        },
    };
});
vi.mock("@/features/auth/hooks/use-invite-only", () => {
    return {
        default: () => {
            return { canSignUp: false, inviteOnly: false, mustSignIn: false, signUpHref: "/auth/sign-in" };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-pending-send", async (importOriginal) => {
    const original = await importOriginal<typeof import("@/features/chat/core/hooks/use-pending-send")>();

    return { ...original, default: () => undefined };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatActions: () => {
            return { cancelStream: vi.fn(), jwtToken: "", sendMessage: harness.sendMessage };
        },
        useChatIsRunning: () => harness.isStreaming,
        useChatIsStreaming: () => {
            return { isStreaming: harness.isStreaming, sseStreamState: harness.sseStreamState };
        },
        useChatLunora: () => {
            return {};
        },
        useChatMessages: () => {
            return { isStreaming: false, messages: [], messagesStatus: "loaded" };
        },
        useChatThread: () => {
            return { isNewThread: harness.threadId === undefined, threadId: harness.threadId };
        },
    };
});

vi.mock("@/features/layout/hooks/use-ui-state", () => {
    return {
        useUserPreferences: () => {
            return { sendBehavior: "enter" };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-comparison-chat", () => {
    return {
        default: () => {
            return { isLoading: false, sendComparisonMessage: vi.fn(async () => undefined) };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-runner-capabilities", () => {
    return { default: () => harness.runner };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: harness.followUpSteer ? { followUpSteer: true } : null };
        },
    };
});

vi.mock("@/lib/auth/server-functions", () => {
    return { default: vi.fn() };
});

vi.mock("@/lib/toast", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/toast")>()), showError: harness.showError, showInfo: harness.showInfo };
});

vi.mock("@/lib/env", () => {
    return { default: { VITE_LUNORA_URL: "http://localhost:8788" } };
});

vi.mock("@/lib/lunora/crpc", () => {
    const proxy: unknown = new Proxy(() => undefined, {
        apply: (_target: unknown, _this: unknown, [args]: unknown[]) => {
            return {
                mutationFn: async (variables: unknown) => {
                    harness.saves.push(variables);
                    await harness.hold;

                    if (harness.fail) {
                        throw harness.fail;
                    }
                },
                queryFn: args === skipToken ? skipToken : async () => null,
                queryKey: ["secret-guard-test"],
            };
        },
        get: () => proxy,
    });

    return {
        useCRPC: () => proxy,
        useAction: () => async () => undefined,
        useLunoraActionOptions: () => {
            return { mutationFn: async () => undefined };
        },
    };
});

vi.mock("./composer-tiptap/use-composer-autocomplete", () => {
    return { default: () => undefined };
});

// The input row stands in with its contract: a send control, a paste control that hands the composer a clipboard, and the notice slot.
const InputArea = ({
    onAttachSecret,
    onPaste,
    onQueue,
    onSteer,
    onSubmit,
    ref,
    secretNotice,
}: {
    onAttachSecret?: () => void;
    onPaste?: (event: unknown) => void;
    onQueue?: () => void;
    onSteer?: () => void;
    onSubmit: () => void;
    ref?: Ref<ComposerInputAreaRef>;
    secretNotice?: ReactNode;
}) => {
    useImperativeHandle(ref, () => {
        return { blur: () => undefined, focus: () => undefined, getEditor: () => null };
    });

    const paste = (text: string) => {
        onPaste?.({
            clipboardData: { getData: (type: string) => (type === "text/plain" ? text : ""), items: [], types: ["text/plain"] },
            defaultPrevented: false,
            preventDefault: () => undefined,
        });
    };

    return (
        <div>
            <button onClick={onSubmit} type="button">
                Send
            </button>
            {onQueue && (
                <button onClick={onQueue} type="button">
                    Queue
                </button>
            )}
            {onSteer && (
                <button onClick={onSteer} type="button">
                    Steer
                </button>
            )}
            {onAttachSecret && (
                <button onClick={onAttachSecret} type="button">
                    Attach a secret
                </button>
            )}
            <button onClick={() => paste(useChatUIStore.getState().composerText)} type="button">
                Paste the draft
            </button>
            <div data-testid="notice">{secretNotice}</div>
        </div>
    );
};

vi.mock("./composer-input-area", () => {
    return { default: InputArea };
});

for (const path of [
    "@/features/chat/voice-mode/auto-read-replies",
    "@/features/chat/voice-mode/voice-mode-button",
    "@/features/chat/prompt-improvement/components/composer-prompt-improvement-button",
    "@/features/chat/components/reference-picker/reference-strip",
    "./completion-sound",
    "@/features/chat/fork/fork-command-source",
    "./composer-prompt-queue",
    "./teammate-steer-panel",
    "./reply-complete-announcement",
    "./turn-step-announcement",
]) {
    vi.doMock(path, () => {
        return { default: () => null };
    });
}

const { default: ComposerInput } = await import("./composer-input");

/** The dialog is a lazy chunk: its first load can be slow on a busy machine. */
const SLOW = 5000;
const SAVED_IN_DRAFT = /^use I saved my .* API key\. for staging$/u;
const SAVED_AFTER_TEXT = /^run test 42 I saved my .* API key\.$/u;
const SAVED_ALONE = /^I saved my .* API key\.$/u;

const LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";

/** A deterministic random-looking string, assembled at runtime so no literal here reads as a real credential. */
const randomLike = (length: number): string => {
    let state = 5;
    let out = "";

    for (let index = 0; index < length; index += 1) {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        out += LETTERS[Math.floor(state / 65_536) % LETTERS.length];
    }

    return out;
};

const SECRET = ["sk", "-", randomLike(40)].join("");
const SECRET_DRAFT = `use ${SECRET} for staging`;

/** The client of the composer last rendered, to look at what its mutation cache keeps. */
const rendered = { client: new QueryClient() };

const renderComposer = () => {
    rendered.client = new QueryClient();

    return render(
        <QueryClientProvider client={rendered.client}>
            <ComposerInput />
        </QueryClientProvider>,
    );
};

/** Text, every attribute and every field's value on the page: more than a person reads. */
const everythingOnPage = (): unknown[] => {
    /* eslint-disable testing-library/no-node-access -- the scan has to reach every element, which no query does */
    const elements = [...document.body.querySelectorAll("*")];

    return [
        document.body.textContent,
        ...elements.flatMap((element) => element.getAttributeNames().map((name) => element.getAttribute(name))),
        ...elements.map((element) => (element as HTMLInputElement).value),
    ];
    /* eslint-enable testing-library/no-node-access */
};

const pressSend = () => {
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
};

const noticeText = () => screen.getByTestId("notice").textContent;

describe("ComposerInput with a secret in the draft", () => {
    beforeEach(() => {
        harness.flag = true;
    });

    afterEach(() => {
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        vi.clearAllMocks();
    });

    it("holds the first send, says why, and never prints the value", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();

        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(screen.getByRole("alert").textContent).toBe("This looks like a secret. Save it, remove it, or send it anyway.");
        // The whole markup, attributes included, not only the text a person reads.
        expect(new XMLSerializer().serializeToString(screen.getByTestId("notice"))).not.toContain(SECRET);
        expect(noticeText()).not.toContain(SECRET);
        expect(useChatUIStore.getState().composerText).toBe(SECRET_DRAFT);
    });

    it("sends the same draft on the next press", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        pressSend();

        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("sends at once from Send anyway", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));

        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("checks an edited draft again", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));
        harness.sendMessage.mockClear();

        useChatUIStore.getState().setComposerText(`${SECRET_DRAFT} please`);
        pressSend();

        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("takes only the secret out of the draft with Remove, and clears the notice", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        fireEvent.click(screen.getByRole("button", { name: "Remove it" }));

        expect(useChatUIStore.getState().composerText).toBe("use for staging");
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("opens the key settings from Save without carrying the value", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        fireEvent.click(screen.getByRole("button", { name: "Save it" }));

        expect(harness.openSettings).toHaveBeenCalledWith("chat-api-keys");
        expect(JSON.stringify(harness.openSettings.mock.calls)).not.toContain(SECRET);
    });

    it("shows the notice on a paste, before any send", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Paste the draft" }));

        expect(screen.getByRole("alert")).toBeTruthy();
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("says nothing about an ordinary draft, and sends it on the first press", () => {
        useChatUIStore.getState().setComposerText("Can you plan a trip to Lisbon? The order id is 3f2b8c1e-9a4d-4e7b-8f10-5c6d7e8f9a0b.");
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Paste the draft" }));

        expect(screen.queryByRole("alert")).toBeNull();

        pressSend();

        expect(screen.queryByRole("alert")).toBeNull();
        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("does nothing with the flag off: no notice, and the first press sends", () => {
        harness.flag = false;
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Paste the draft" }));

        expect(screen.queryByRole("alert")).toBeNull();

        pressSend();

        expect(screen.queryByRole("alert")).toBeNull();
        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("treats a flag that has not loaded as off", () => {
        harness.flag = undefined;
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();

        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });
});

describe("ComposerInput with the attach flag on", () => {
    beforeEach(() => {
        harness.flag = true;
        harness.attachFlag = true;
        harness.saves.length = 0;
    });

    afterEach(() => {
        harness.attachFlag = false;
        harness.hold = null;
        harness.fail = null;
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        vi.clearAllMocks();
    });

    const openFromNotice = async () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        fireEvent.click(screen.getByRole("button", { name: "Save it" }));

        return await screen.findByLabelText("Secret", undefined, { timeout: SLOW });
    };

    it("opens the dialog from Save it with the flagged value in a masked field and the provider chosen", async () => {
        const field = (await openFromNotice()) as HTMLInputElement;

        expect(field.type).toBe("password");
        expect(field.value).toBe(SECRET);
        expect(screen.getByLabelText("Where it goes")).toHaveProperty("value", "openai");
        expect(harness.openSettings).not.toHaveBeenCalled();
        // The value sits in the field's value only, never in the text a person or a screen reader reads.
        expect(document.body.textContent).not.toContain(SECRET);
    });

    it("saves the value, puts a plain line where it was, and never sends the value", async () => {
        await openFromNotice();
        fireEvent.click(screen.getByRole("button", { name: "Save secret" }));

        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(SAVED_IN_DRAFT), { timeout: SLOW });
        expect(harness.saves).toStrictEqual([{ use: { kind: "provider_key", provider: "openai" }, value: SECRET }]);
        await waitFor(() => expect(screen.queryByLabelText("Secret")).toBeNull(), { timeout: SLOW });
        await waitFor(() => expect(screen.queryByRole("alert")).toBeNull(), { timeout: SLOW });

        pressSend();

        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(harness.sendMessage.mock.calls)).not.toContain(SECRET);
        expect(useChatUIStore.getState().composerText).not.toContain(SECRET);
    });

    it("offers Attach a secret in the menu, opens an empty dialog each time, and adds the line to the draft", async () => {
        useChatUIStore.getState().setComposerText("here you go");
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Attach a secret" }));

        const typed = (await screen.findByLabelText("Secret", undefined, { timeout: SLOW })) as HTMLInputElement;

        expect(typed.type).toBe("password");
        expect(typed.value).toBe("");
        expect(screen.getByRole("button", { name: "Save secret" }).hasAttribute("disabled")).toBe(true);

        fireEvent.change(typed, { target: { value: SECRET } });
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByLabelText("Secret")).toBeNull(), { timeout: SLOW });
        fireEvent.click(screen.getByRole("button", { name: "Attach a secret" }));

        expect(((await screen.findByLabelText("Secret", undefined, { timeout: SLOW })) as HTMLInputElement).value).toBe("");
        expect(harness.saves).toHaveLength(0);
        expect(useChatUIStore.getState().composerText).toBe("here you go");
    });

    it("clears the field when the value is sent", async () => {
        useChatUIStore.getState().setComposerText("");
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Attach a secret" }));
        fireEvent.change(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }), { target: { value: SECRET } });
        fireEvent.change(screen.getByLabelText("Where it goes"), { target: { value: "anthropic" } });
        fireEvent.click(screen.getByRole("button", { name: "Save secret" }));

        await waitFor(() => expect(harness.saves).toHaveLength(1), { timeout: SLOW });
        expect(useChatUIStore.getState().composerText).toMatch(SAVED_ALONE);
        expect(useChatUIStore.getState().composerText).not.toContain(SECRET);
    });

    it("takes the secret out of a draft that already holds it, even when it is typed again in the dialog from the menu", async () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Attach a secret" }));
        fireEvent.change(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }), { target: { value: SECRET } });
        fireEvent.change(screen.getByLabelText("Where it goes"), { target: { value: "openai" } });
        fireEvent.click(screen.getByRole("button", { name: "Save secret" }));

        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(SAVED_IN_DRAFT), { timeout: SLOW });
        expect(useChatUIStore.getState().composerText).not.toContain(SECRET);
    });

    it("leaves ordinary text alone when the value typed in the dialog is not a secret by itself", async () => {
        useChatUIStore.getState().setComposerText("run test 42");
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Attach a secret" }));
        fireEvent.change(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }), { target: { value: "test" } });
        fireEvent.change(screen.getByLabelText("Where it goes"), { target: { value: "openai" } });
        fireEvent.click(screen.getByRole("button", { name: "Save secret" }));

        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(SAVED_AFTER_TEXT), { timeout: SLOW });
    });

    it("leaves the value nowhere after a failed save: not in the field, the draft, the page, the call's cache, a toast or the console", async () => {
        const spies = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log"), vi.spyOn(console, "info")];

        harness.fail = new Error("The secret could not be stored");
        useChatUIStore.getState().setComposerText("");
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Attach a secret" }));
        fireEvent.change(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }), { target: { value: SECRET } });
        fireEvent.change(screen.getByLabelText("Where it goes"), { target: { value: "openai" } });
        fireEvent.click(screen.getByRole("button", { name: "Save secret" }));

        const alert = await screen.findByRole("alert", undefined, { timeout: SLOW });

        expect(alert.textContent).not.toContain(SECRET);
        expect(harness.saves).toHaveLength(1);
        // The field was emptied when the value went, and the draft was never given it.
        expect((screen.getByLabelText("Secret") as HTMLInputElement).value).toBe("");
        expect(useChatUIStore.getState().composerText).toBe("");
        expect(JSON.stringify(everythingOnPage())).not.toContain(SECRET);
        expect(
            JSON.stringify(
                rendered.client
                    .getMutationCache()
                    .getAll()
                    .map((mutation) => mutation.state.variables),
            ),
        ).not.toContain(SECRET);
        expect(JSON.stringify([harness.showError.mock.calls, harness.showInfo.mock.calls])).not.toContain(SECRET);

        for (const spy of spies) {
            expect(JSON.stringify(spy.mock.calls)).not.toContain(SECRET);
        }

        harness.fail = null;
    });

    it("keeps the dialog open while a save is in flight, so its success can still clean the draft", async () => {
        let release: () => void = () => undefined;

        // The web `lib` target predates `Promise.withResolvers`.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
        harness.hold = new Promise<void>((resolve) => {
            release = resolve;
        });
        await openFromNotice();
        fireEvent.click(screen.getByRole("button", { name: "Save secret" }));

        await waitFor(() => expect(harness.saves).toHaveLength(1), { timeout: SLOW });
        expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);
        fireEvent.keyDown(screen.getByLabelText("Secret"), { key: "Escape" });
        expect(screen.getByLabelText("Secret")).not.toBeNull();

        release();
        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(SAVED_IN_DRAFT), { timeout: SLOW });
        expect(useChatUIStore.getState().composerText).not.toContain(SECRET);
        harness.hold = null;
    });

    it("offers nothing with the attach flag off, and Save it still opens the key settings", () => {
        harness.attachFlag = false;
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();

        expect(screen.queryByRole("button", { name: "Attach a secret" })).toBeNull();

        pressSend();
        fireEvent.click(screen.getByRole("button", { name: "Save it" }));

        expect(harness.openSettings).toHaveBeenCalledWith("chat-api-keys");
    });
});

describe("ComposerInput with a secret in the draft while a reply streams", () => {
    beforeEach(() => {
        harness.flag = true;
        harness.isStreaming = true;
        harness.sseStreamState = "stream-1";
        harness.threadId = "thread-1";
        harness.runner = { groups: { turns: { followUp: { kind: "steer" } } } };
        usePromptQueueStore.setState({ offlineHolds: {}, queues: {} });
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
    });

    afterEach(() => {
        harness.followUpSteer = false;
        harness.isStreaming = false;
        harness.runner = null;
        harness.sseStreamState = null;
        harness.threadId = undefined;
        useChatUIStore.getState().clearComposer();
        vi.clearAllMocks();
    });

    const queued = () => usePromptQueueStore.getState().queues["thread-1"]?.items ?? [];

    it("holds the steer button, and Send anyway steers", () => {
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Steer" }));

        expect(queued()).toHaveLength(0);
        expect(screen.getByRole("alert")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));

        expect(queued()).toHaveLength(1);
        expect(queued()[0]).toMatchObject({ steer: { pending: true, streamId: "stream-1" } });
    });

    it("holds the queue button, and Send anyway queues without steering even when steering is the default", () => {
        harness.followUpSteer = true;
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Queue" }));

        expect(queued()).toHaveLength(0);

        fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));

        expect(queued()).toHaveLength(1);
        expect(queued()[0]?.steer).toBeUndefined();
    });
});
