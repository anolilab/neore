/**
 * A draft that looks like a secret is held once before it is sent: the notice under the input offers to save it, remove it or send
 * it anyway. The check runs in the browser, behind the `composer-secret-guard` flag, and the notice never shows the value.
 */
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode, Ref } from "react";
import { useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useHeldSecretsStore } from "@/features/chat/core/stores/held-secrets-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import { requestComposerSubmit } from "@/features/chat/core/utils/composer-submit";
import { useFanOutStore } from "@/features/chat/fan-out/fan-out-store";

import type { ComposerInputAreaRef } from "./composer-input-area";

const harness = vi.hoisted(() => {
    return {
        /** What the Paste control hands the composer. */
        clipboard: "",
        clipboardHtml: "",
        /** The `composer-secret-attach` flag; the guard's own flag is `flag`. */
        attachFlag: false as boolean | undefined,
        flag: true as boolean | undefined,
        /** While set, a save fails with it. */
        fail: null as Error | null,
        /** While set, only a save of this value fails. */
        failValue: null as string | null,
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
        upload: vi.fn(async ({ file }: { file: File }) => {
            return { file, metadata: { fileId: "file-1" }, name: file.name };
        }),
        showError: vi.fn(),
        showInfo: vi.fn(),
        /** The starts of a send to several agents: each of them has the message, and no chat opens here. */
        startSeveral: vi.fn(async () => []),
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

vi.mock("@/features/chat/fan-out/start-several", () => {
    return { startSeveral: harness.startSeveral };
});

vi.mock("@/lib/auth/current-user", () => {
    return { currentUserId: () => "user-1" };
});

vi.mock("@/lib/auth/server-functions", () => {
    return { default: vi.fn() };
});

vi.mock("@/lib/toast", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/toast")>()), showError: harness.showError, showInfo: harness.showInfo };
});

vi.mock("@/features/chat/core/adapters/lunora-attachment-adapter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("@/features/chat/core/adapters/lunora-attachment-adapter")>()),
        createLunoraAttachmentAdapter: () => {
            return { accept: "", add: vi.fn(), remove: vi.fn(), send: vi.fn(), upload: harness.upload };
        },
    };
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

                    if (harness.fail && (harness.failValue === null || (variables as { value: string }).value === harness.failValue)) {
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
    afterTextarea,
    onAttachSecret,
    onPaste,
    onQueue,
    onSteer,
    onSubmit,
    ref,
    secretNotice,
}: {
    afterTextarea?: ReactNode;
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
            clipboardData: {
                getData: (type: string) => ({ "text/html": harness.clipboardHtml, "text/plain": text })[type] ?? "",
                items: [],
                types: ["text/plain"],
            },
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
            <button onClick={() => paste(harness.clipboard)} type="button">
                Paste
            </button>
            {afterTextarea}
            <div data-testid="notice">{secretNotice}</div>
        </div>
    );
};

vi.mock("./composer-input-area", () => {
    return { default: InputArea };
});

for (const path of [
    "@/features/chat/voice-mode/auto-read-replies",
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

vi.doMock("@/features/chat/voice-mode/voice-mode-button", () => {
    return { default: ({ unavailable }: { unavailable?: string }) => <p data-testid="voice">{unavailable}</p> };
});

const { default: ComposerInput } = await import("./composer-input");

/** The dialog is a lazy chunk: its first load can be slow on a busy machine. */
const SLOW = 5000;
const HELD_IN_DRAFT = /^use \[secret-[a-z2-9]{4}\] for staging$/u;
const SAVED_IN_DRAFT = /^use I saved my OpenAI API key\. for staging$/u;
const SAVED_AFTER_TEXT = /^run test 42 I saved my OpenAI API key\.$/u;
const HELD_PAIR = /^openai \[secret-[a-z2-9]{4}\] github \[secret-[a-z2-9]{4}\] thanks$/u;
const SENT_WITH_LINE = /openai I saved my OpenAI API key\. github thanks/u;
const ONE_SAVED_ONE_HELD = /^I saved my OpenAI API key\. \[secret-[a-z2-9]{4}\]$/u;
const NO_LONGER_HELD = /no longer holds/u;
const LABELLED_HELD = /^password: \[secret-[a-z2-9]{4}\]$/u;
const SAVED_THEN_HELD = /^use I saved my OpenAI API key\. password: \[secret-[a-z2-9]{4}\]$/u;
const KEY_HELD = /^Key:? \[secret-[a-z2-9]{4}\]$/u;
const USE_HELD = /^use \[secret-[a-z2-9]{4}\]$/u;
const HELD_ALONE = /^\[secret-[a-z2-9]{4}\]$/u;
const SAVED_ALONE = /^I saved my Anthropic API key\.$/u;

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
const OTHER_SECRET = ["gh", "p_", randomLike(36)].join("");
/** A shape Markdown would escape: `_` becomes `\\_`. */
const UNDERSCORED = ["sk", "_live_", randomLike(26)].join("");
const KEY_LABEL = ["OPENSSH ", "PRIVATE ", "KEY"].join("");
const KEY_BLOCK = [`-----BEGIN ${KEY_LABEL}-----`, randomLike(64), `-----END ${KEY_LABEL}-----`].join("\n");
const SECRET_DRAFT = `use ${SECRET} for staging`;

/** The client of the composer last rendered, to look at what its mutation cache keeps. */
const rendered = { client: new QueryClient() };

/** A promise the test settles. */
const deferred = () => {
    let resolve: () => void = () => undefined;

    // The web `lib` target predates `Promise.withResolvers`.
    const promise = new Promise<void>((_resolve) => {
        resolve = _resolve;
    });

    return { promise, resolve: () => resolve() };
};

const composer = (props: { offersAgents?: boolean } = {}) => (
    <QueryClientProvider client={rendered.client}>
        <ComposerInput {...props} />
    </QueryClientProvider>
);

const renderComposer = (props?: { offersAgents?: boolean }) => {
    rendered.client = new QueryClient();

    return render(composer(props));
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

    it("sends at once from Send anyway", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        await user.click(screen.getByRole("button", { name: "Send anyway" }));

        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("checks an edited draft again", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        await user.click(screen.getByRole("button", { name: "Send anyway" }));
        harness.sendMessage.mockClear();

        useChatUIStore.getState().setComposerText(`${SECRET_DRAFT} please`);
        pressSend();

        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("takes only the secret out of the draft with Remove, and clears the notice", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        await user.click(screen.getByRole("button", { name: "Remove it" }));

        expect(useChatUIStore.getState().composerText).toBe("use for staging");
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("opens the key settings from Save without carrying the value", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        await user.click(screen.getByRole("button", { name: "Save it" }));

        expect(harness.openSettings).toHaveBeenCalledWith("chat-api-keys");
        expect(JSON.stringify(harness.openSettings.mock.calls)).not.toContain(SECRET);
    });

    it("shows the notice on a paste, before any send", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Paste the draft" }));

        expect(screen.getByRole("alert")).toBeTruthy();
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("says nothing about an ordinary draft, and sends it on the first press", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText("Can you plan a trip to Lisbon? The order id is 3f2b8c1e-9a4d-4e7b-8f10-5c6d7e8f9a0b.");
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Paste the draft" }));

        expect(screen.queryByRole("alert")).toBeNull();

        pressSend();

        expect(screen.queryByRole("alert")).toBeNull();
        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("does nothing with the flag off: no notice, and the first press sends", async () => {
        const user = userEvent.setup();

        harness.flag = false;
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Paste the draft" }));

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
        harness.failValue = null;
        harness.clipboardHtml = "";
        useHeldSecretsStore.getState().clear();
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

    it("takes the value out of the draft as the review opens, puts a plain line where it was, and never sends the value", async () => {
        const user = userEvent.setup();

        await openFromNotice();

        expect(useChatUIStore.getState().composerText).toMatch(HELD_IN_DRAFT);

        await user.click(screen.getByRole("button", { name: "Continue" }));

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
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText("here you go");
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Attach a secret" }));

        const typed = (await screen.findByLabelText("Secret", undefined, { timeout: SLOW })) as HTMLInputElement;

        expect(typed.type).toBe("password");
        expect(typed.value).toBe("");
        expect(screen.getByRole("button", { name: "Save secret" }).hasAttribute("disabled")).toBe(true);

        fireEvent.change(typed, { target: { value: SECRET } });
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByLabelText("Secret")).toBeNull(), { timeout: SLOW });
        await user.click(screen.getByRole("button", { name: "Attach a secret" }));

        expect(((await screen.findByLabelText("Secret", undefined, { timeout: SLOW })) as HTMLInputElement).value).toBe("");
        expect(harness.saves).toHaveLength(0);
        expect(useChatUIStore.getState().composerText).toBe("here you go");
    });

    it("saves the secret exactly as typed, and still takes it out of a draft that holds it without the spaces", async () => {
        useChatUIStore.getState().setComposerText(`my key is ${SECRET} ok`);
        renderComposer();
        await userEvent.click(screen.getByRole("button", { name: "Attach a secret" }));
        await userEvent.type(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }), `  ${SECRET} `);
        await userEvent.selectOptions(screen.getByLabelText("Where it goes"), "openai");
        await userEvent.click(screen.getByRole("button", { name: "Save secret" }));

        await waitFor(() => expect(harness.saves).toStrictEqual([{ use: { kind: "provider_key", provider: "openai" }, value: `  ${SECRET} ` }]), {
            timeout: SLOW,
        });
        await waitFor(() => expect(useChatUIStore.getState().composerText).not.toContain(SECRET), { timeout: SLOW });
    });

    it("clears the field when the value is sent", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText("");
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Attach a secret" }));
        fireEvent.change(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }), { target: { value: SECRET } });
        await user.selectOptions(screen.getByLabelText("Where it goes"), "anthropic");
        await user.click(screen.getByRole("button", { name: "Save secret" }));

        await waitFor(() => expect(harness.saves).toHaveLength(1), { timeout: SLOW });
        expect(useChatUIStore.getState().composerText).toMatch(SAVED_ALONE);
        expect(useChatUIStore.getState().composerText).not.toContain(SECRET);
    });

    it("takes the secret out of a draft that already holds it, even when it is typed again in the dialog from the menu", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Attach a secret" }));
        fireEvent.change(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }), { target: { value: SECRET } });
        await user.selectOptions(screen.getByLabelText("Where it goes"), "openai");
        await user.click(screen.getByRole("button", { name: "Save secret" }));

        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(SAVED_IN_DRAFT), { timeout: SLOW });
        expect(useChatUIStore.getState().composerText).not.toContain(SECRET);
    });

    it("leaves ordinary text alone when the value typed in the dialog is not a secret by itself", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText("run test 42");
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Attach a secret" }));
        await user.clear(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }));
        await user.type(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }), "test");
        await user.selectOptions(screen.getByLabelText("Where it goes"), "openai");
        await user.click(screen.getByRole("button", { name: "Save secret" }));

        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(SAVED_AFTER_TEXT), { timeout: SLOW });
    });

    it("leaves the value nowhere after a failed save: not in the field, the draft, the page, the call's cache, a toast or the console", async () => {
        const user = userEvent.setup();

        const spies = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log"), vi.spyOn(console, "info")];

        harness.fail = new Error("The secret could not be stored");
        useChatUIStore.getState().setComposerText("");
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Attach a secret" }));
        fireEvent.change(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }), { target: { value: SECRET } });
        await user.selectOptions(screen.getByLabelText("Where it goes"), "openai");
        await user.click(screen.getByRole("button", { name: "Save secret" }));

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

    it("says plainly why the server did not take a secret that is too easy to guess", async () => {
        const user = userEvent.setup();

        harness.fail = Object.assign(new Error("weak"), { data: { code: "SECRET_HEADER_WEAK" } });
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Attach a secret" }));
        await user.click(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }));
        await user.paste(SECRET);
        await user.selectOptions(screen.getByLabelText("Where it goes"), "openai");
        await user.click(screen.getByRole("button", { name: "Save secret" }));

        const alert = await screen.findByRole("alert", undefined, { timeout: SLOW });

        expect(alert.textContent).toContain("too easy to guess, so nothing was saved");
        harness.fail = null;
    });

    it("keeps the dialog open while a save is in flight, so its success can still clean the draft", async () => {
        const user = userEvent.setup();

        let release: () => void = () => undefined;

        // The web `lib` target predates `Promise.withResolvers`.
        harness.hold = new Promise<void>((resolve) => {
            release = resolve;
        });
        await openFromNotice();
        await user.click(screen.getByRole("button", { name: "Continue" }));

        await waitFor(() => expect(harness.saves).toHaveLength(1), { timeout: SLOW });
        expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);
        act(() => {
            screen.getByLabelText("Secret").focus();
        });
        await user.keyboard("{Escape}");
        expect(screen.getByLabelText("Secret")).not.toBeNull();

        release();
        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(SAVED_IN_DRAFT), { timeout: SLOW });
        expect(useChatUIStore.getState().composerText).not.toContain(SECRET);
        harness.hold = null;
    });

    const pasteAndSend = async (text: string) => {
        harness.clipboard = text;
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Paste" }));
        await waitFor(() => expect(useChatUIStore.getState().composerText).not.toBe(""), { timeout: SLOW });

        const draft = useChatUIStore.getState().composerText;

        pressSend();

        return draft;
    };

    const rows = async () => await screen.findAllByRole("group", undefined, { timeout: SLOW });
    const rowAt = async (index: number): Promise<HTMLElement | undefined> => {
        const all = await rows();

        return all[index];
    };
    const chooseIn = (row: HTMLElement | undefined, destination: string) => {
        fireEvent.change(within(row ?? document.body).getByLabelText("Where it goes"), { target: { value: destination } });
    };

    it("keeps pasted secrets out of the draft, reviews them together before the send, and sends once each is decided", async () => {
        const user = userEvent.setup();

        const draft = await pasteAndSend(`openai ${SECRET} github ${OTHER_SECRET} thanks`);

        expect(draft).toMatch(HELD_PAIR);
        expect(harness.sendMessage).not.toHaveBeenCalled();

        const [first, second] = await rows();

        // The key's prefix names its place; the other secret is the person's to decide, and nothing goes out before that.
        expect(screen.getByRole("button", { name: "Continue and send" }).hasAttribute("disabled")).toBe(true);
        expect(within(first ?? document.body).getByLabelText("Where it goes")).toHaveProperty("value", "openai");
        chooseIn(second, "leave-out");
        await user.click(screen.getByRole("button", { name: "Continue and send" }));

        await waitFor(() => expect(harness.sendMessage).toHaveBeenCalledTimes(1), { timeout: SLOW });
        expect(harness.saves).toStrictEqual([{ use: { kind: "provider_key", provider: "openai" }, value: SECRET }]);

        const sent = JSON.stringify(harness.sendMessage.mock.calls);

        expect(sent).toMatch(SENT_WITH_LINE);
        expect(sent).not.toContain(SECRET);
        expect(sent).not.toContain(OTHER_SECRET);
        expect(useHeldSecretsStore.getState().secrets).toStrictEqual({});
    });

    it("sends a secret as typed when the person chooses that, without asking twice", async () => {
        const user = userEvent.setup();

        await pasteAndSend(`use ${OTHER_SECRET}`);
        const first = await rowAt(0);

        chooseIn(first, "as-typed");
        await user.click(screen.getByRole("button", { name: "Continue and send" }));

        await waitFor(() => expect(harness.sendMessage).toHaveBeenCalledTimes(1), { timeout: SLOW });
        expect(JSON.stringify(harness.sendMessage.mock.calls)).toContain(OTHER_SECRET);
        expect(harness.saves).toHaveLength(0);
    });

    it("sends nothing when one save fails, and keeps only that secret to decide", async () => {
        const user = userEvent.setup();

        harness.fail = new Error("The secret could not be stored");
        harness.failValue = OTHER_SECRET;
        await pasteAndSend(`${SECRET} ${OTHER_SECRET}`);
        const second = await rowAt(1);

        chooseIn(second, "groq");
        await user.click(screen.getByRole("button", { name: "Continue and send" }));

        expect(await screen.findByText("The secret could not be saved. Try again.", undefined, { timeout: SLOW })).toBeTruthy();
        expect(await rows()).toHaveLength(1);
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toMatch(ONE_SAVED_ONE_HELD);

        harness.fail = null;
        // The first one is saved as the OpenAI key by now: the one that is left must not replace it.
        chooseIn(await rowAt(0), "openai");

        expect(screen.getByRole("alert").textContent).toBe("Another secret here already goes to that place.");
        expect(screen.getByRole("button", { name: "Continue and send" }).hasAttribute("disabled")).toBe(true);

        chooseIn(await rowAt(0), "groq");
        await user.click(screen.getByRole("button", { name: "Continue and send" }));

        await waitFor(() => expect(harness.sendMessage).toHaveBeenCalledTimes(1), { timeout: SLOW });
        expect(JSON.stringify(harness.sendMessage.mock.calls)).not.toContain(OTHER_SECRET);
    });

    it("refuses two secrets for the same place, which would overwrite each other", async () => {
        await pasteAndSend(`${SECRET} ${OTHER_SECRET}`);
        const second = await rowAt(1);

        chooseIn(second, "openai");

        expect(screen.getByRole("alert").textContent).toBe("Another secret here already goes to that place.");
        expect(screen.getByRole("button", { name: "Continue and send" }).hasAttribute("disabled")).toBe(true);
    });

    it("gives a long paste's file the tokens only, and the draft their chips, so the send still asks", async () => {
        const user = userEvent.setup();

        const lines = Array.from({ length: 12 }, (_, index) => `SETTING_${String(index)}=on`);

        harness.clipboard = [...lines, `OPENAI_API_KEY=${SECRET}`].join("\n");
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Paste" }));
        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(HELD_ALONE), { timeout: SLOW });

        const file = harness.upload.mock.calls[0]?.[0].file;
        const content = await file?.text();

        expect(content).toContain(`OPENAI_API_KEY=${useChatUIStore.getState().composerText}`);
        expect(content).not.toContain(SECRET);

        pressSend();

        expect(await rows()).toHaveLength(1);
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("asks while the long paste's file is still going up", async () => {
        const user = userEvent.setup();

        // Never answers: the upload is still going when the send is pressed.
        harness.upload.mockReturnValueOnce(new Promise<never>(() => {}));
        harness.clipboard = `${"a line of settings\n".repeat(12)}OPENAI_API_KEY=${SECRET}`;
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Paste" }));
        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(HELD_ALONE), { timeout: SLOW });
        pressSend();

        expect(await rows()).toHaveLength(1);
    });

    it("leaves a private key block out or in, and offers no place that could not store it", async () => {
        await pasteAndSend(KEY_BLOCK);

        const [row] = await rows();
        const offered = within(row ?? document.body)
            .getAllByRole("option")
            .filter((option) => !(option as HTMLOptionElement).disabled)
            .map((option) => option.textContent);

        expect(offered).toStrictEqual(["Choose a destination", "Nowhere, leave it out", "In the message, as it was typed"]);
    });

    it("says that a reload dropped a held secret, and takes its token out", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText("use [secret-ab2c] here");
        renderComposer();
        pressSend();

        expect(await screen.findByText(NO_LONGER_HELD, undefined, { timeout: SLOW })).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Continue and send" }));

        await waitFor(() => expect(harness.sendMessage).toHaveBeenCalledTimes(1), { timeout: SLOW });
        expect(JSON.stringify(harness.sendMessage.mock.calls)).not.toContain("[secret-");
    });

    it("holds a pasted value that only the typed label before it makes a secret", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText("password: ");
        harness.clipboard = "hunter22x";
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Paste" }));

        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(LABELLED_HELD), { timeout: SLOW });
    });

    it("goes on after a review whose saved line stands behind the key's label, without a second question", async () => {
        const user = userEvent.setup();

        await pasteAndSend(`OPENAI_API_KEY=${SECRET}`);
        await user.click(await screen.findByRole("button", { name: "Continue and send" }, { timeout: SLOW }));

        await waitFor(() => expect(harness.sendMessage).toHaveBeenCalledTimes(1), { timeout: SLOW });
        expect(JSON.stringify(harness.sendMessage.mock.calls)).toContain("OPENAI_API_KEY=I saved my OpenAI API key.");
    });

    it("opens the review again for a secret typed while it was open, instead of sending it with the rest", async () => {
        const user = userEvent.setup();

        await pasteAndSend(`use ${SECRET}`);
        await rows();
        useChatUIStore.getState().setComposerText(`${useChatUIStore.getState().composerText} password: hunter22x`);
        await user.click(screen.getByRole("button", { name: "Continue and send" }));

        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(SAVED_THEN_HELD), { timeout: SLOW });
        expect(await rows()).toHaveLength(1);
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("takes a typed secret out of a draft that becomes a file, and keeps its chip", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText(`password: hunter22x\n${"a line of notes\n".repeat(40)}`);
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Convert" }));

        await waitFor(() => expect(harness.upload).toHaveBeenCalled(), { timeout: SLOW });
        expect(await harness.upload.mock.calls[0]?.[0].file.text()).not.toContain("hunter22x");
        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(HELD_ALONE), { timeout: SLOW });
    });

    it("keeps the file's text out of the draft when a secret of it was decided while it was going up", async () => {
        const user = userEvent.setup();

        const upload = deferred();

        harness.upload.mockImplementationOnce(async ({ file }) => {
            await upload.promise;

            return { file, metadata: { fileId: "file-1" }, name: file.name };
        });
        useChatUIStore.getState().setComposerText(`password: hunter22x\n${"a line of notes\n".repeat(40)}`);
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Convert" }));
        await waitFor(() => expect(harness.upload).toHaveBeenCalled(), { timeout: SLOW });
        pressSend();

        const [row] = await rows();

        await user.selectOptions(within(row ?? document.body).getByLabelText("Where it goes"), "as-typed");
        await user.click(screen.getByRole("button", { name: "Continue and send" }));
        await waitFor(() => expect(useChatUIStore.getState().composerText).toContain("hunter22x"), { timeout: SLOW });
        await act(async () => {
            upload.resolve();
            await upload.promise;
        });

        await waitFor(() => expect(harness.sendMessage).toHaveBeenCalledTimes(1), { timeout: SLOW });
        expect(JSON.stringify(harness.sendMessage.mock.calls)).not.toContain("a line of notes");
        expect(JSON.stringify(harness.sendMessage.mock.calls)).toContain("hunter22x");
    });

    it("takes no change to a secret while the save of it runs", async () => {
        const user = userEvent.setup();

        const save = deferred();

        harness.hold = save.promise;
        await pasteAndSend(`use ${SECRET}`);

        const [row] = await rows();

        await user.click(screen.getByRole("button", { name: "Continue and send" }));
        await waitFor(() => expect(harness.saves).toHaveLength(1), { timeout: SLOW });

        expect(
            within(row ?? document.body)
                .getByLabelText("Where it goes")
                .matches(":disabled"),
        ).toBe(true);

        await act(async () => {
            save.resolve();
            await save.promise;
        });
    });

    it("closes the review when the account changes, and drops the values", async () => {
        await pasteAndSend(`use ${SECRET}`);
        await rows();
        act(() => {
            useHeldSecretsStore.getState().clear();
        });

        expect(screen.queryByRole("group")).toBeNull();
        expect(useHeldSecretsStore.getState().secrets).toStrictEqual({});
    });

    it("does not write the line of an attached secret into another chat's draft", async () => {
        const user = userEvent.setup();

        const hold = deferred();

        harness.hold = hold.promise;
        harness.threadId = "thread-a";

        const view = render(composer());

        await user.click(screen.getByRole("button", { name: "Attach a secret" }));
        fireEvent.change(await screen.findByLabelText("Secret", undefined, { timeout: SLOW }), { target: { value: SECRET } });
        await user.selectOptions(screen.getByLabelText("Where it goes"), "openai");
        await user.click(screen.getByRole("button", { name: "Save secret" }));
        await waitFor(() => expect(harness.saves).toHaveLength(1), { timeout: SLOW });
        harness.threadId = "thread-b";
        useChatUIStore.getState().setComposerText("a draft of another chat");
        view.rerender(composer());
        await act(async () => {
            hold.resolve();
            await hold.promise;
        });

        expect(useChatUIStore.getState().composerText).toBe("a draft of another chat");
        harness.threadId = undefined;
    });

    it.each([
        ["beside bold text", (key: string) => `<p><b>Key:</b> ${key}</p>`, true],
        ["with a part of it in bold", (key: string) => `<p><b>Key</b> <b>${key.slice(0, 14)}</b>${key.slice(14)}</p>`, true],
        ["with no plain text beside the HTML", (key: string) => `<p><b>Key:</b> ${key}</p>`, false],
    ])("takes a key out of formatted text whole, %s", async (_name, html, hasPlain) => {
        const user = userEvent.setup();

        harness.clipboardHtml = html(UNDERSCORED);
        harness.clipboard = hasPlain ? `Key: ${UNDERSCORED}` : "";
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Paste" }));

        await waitFor(() => expect(Object.values(useHeldSecretsStore.getState().secrets)).toStrictEqual([UNDERSCORED]), { timeout: SLOW });
        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(KEY_HELD), { timeout: SLOW });
    });

    it("asks again for the same key in the next message, once one went out as typed", async () => {
        const user = userEvent.setup();

        await pasteAndSend(`use ${OTHER_SECRET}`);
        chooseIn(await rowAt(0), "as-typed");
        await user.click(screen.getByRole("button", { name: "Continue and send" }));
        await waitFor(() => expect(harness.sendMessage).toHaveBeenCalledTimes(1), { timeout: SLOW });

        // What the send does with the draft it took.
        useChatUIStore.getState().clearComposer();

        expect(useHeldSecretsStore.getState().settled).toStrictEqual([]);

        useChatUIStore.getState().setIsSubmitting(false);
        await user.click(screen.getByRole("button", { name: "Paste" }));

        await waitFor(() => expect(useChatUIStore.getState().composerText).toMatch(USE_HELD), { timeout: SLOW });
    });

    it("asks about a typed secret in the same review as a pasted one", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText("password: hunter22secret and ");
        harness.clipboard = OTHER_SECRET;
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Paste" }));
        await waitFor(() => expect(Object.keys(useHeldSecretsStore.getState().secrets)).toHaveLength(1), { timeout: SLOW });
        pressSend();

        expect(await rows()).toHaveLength(2);
        expect(useChatUIStore.getState().composerText).not.toContain("hunter22secret");
    });

    it("saves and sends nothing more once another chat is open", async () => {
        const user = userEvent.setup();

        const hold = deferred();

        harness.hold = hold.promise;
        harness.threadId = "thread-a";
        harness.clipboard = `${SECRET} ${OTHER_SECRET}`;

        const view = render(composer());

        await user.click(screen.getByRole("button", { name: "Paste" }));
        await waitFor(() => expect(useChatUIStore.getState().composerText).not.toBe(""), { timeout: SLOW });
        pressSend();

        const second = await rowAt(1);

        chooseIn(second, "groq");
        await user.click(screen.getByRole("button", { name: "Continue and send" }));
        await waitFor(() => expect(harness.saves).toHaveLength(1), { timeout: SLOW });

        harness.threadId = "thread-b";
        useChatUIStore.getState().setComposerText("a draft of another chat");
        view.rerender(composer());
        hold.resolve();

        await waitFor(() => expect(screen.queryByRole("group")).toBeNull(), { timeout: SLOW });
        await Promise.resolve();
        expect(harness.saves).toHaveLength(1);
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("a draft of another chat");
        harness.threadId = undefined;
    });

    it("keeps the draft and the secret when the review is cancelled", async () => {
        const user = userEvent.setup();

        const draft = await pasteAndSend(`use ${SECRET}`);

        await rows();
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        expect(useChatUIStore.getState().composerText).toBe(draft);
        expect(Object.values(useHeldSecretsStore.getState().secrets)).toStrictEqual([SECRET]);
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("offers nothing with the attach flag off, and Save it still opens the key settings", async () => {
        const user = userEvent.setup();

        harness.attachFlag = false;
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();

        expect(screen.queryByRole("button", { name: "Attach a secret" })).toBeNull();

        pressSend();
        await user.click(screen.getByRole("button", { name: "Save it" }));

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

    it("holds the steer button, and Send anyway steers", async () => {
        const user = userEvent.setup();

        // The run does not answer the steer yet: once it does, the chip is no longer pending, which a real click gives time for.
        harness.hold = new Promise<void>(() => {});
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Steer" }));

        expect(queued()).toHaveLength(0);
        expect(screen.getByRole("alert")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Send anyway" }));

        expect(queued()).toHaveLength(1);
        expect(queued()[0]).toMatchObject({ steer: { pending: true, streamId: "stream-1" } });
    });

    it("holds the queue button, and Send anyway queues without steering even when steering is the default", async () => {
        const user = userEvent.setup();

        harness.followUpSteer = true;
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Queue" }));

        expect(queued()).toHaveLength(0);

        await user.click(screen.getByRole("button", { name: "Send anyway" }));

        expect(queued()).toHaveLength(1);
        expect(queued()[0]?.steer).toBeUndefined();
    });
});

describe("ComposerInput with several agents chosen for the message", () => {
    const agents = ["claude", "codex"].map((agentKey) => {
        return { agentKey, agentLabel: agentKey };
    });

    beforeEach(() => {
        harness.flag = true;
        useFanOutStore.setState({
            pick: { account: { epoch: 0, userId: "user-1" }, agents, deviceId: "d1", deviceName: "Laptop", folderId: "f1", folderLabel: "repo" },
        });
    });

    afterEach(() => {
        useFanOutStore.setState({ pick: undefined });
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        vi.clearAllMocks();
    });

    it("holds a secret as any send does, then sends to the agents and to no model, and empties the draft", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer({ offersAgents: true });
        await user.click(screen.getByRole("button", { name: "Send" }));

        expect(screen.getByRole("alert")).toBeTruthy();
        expect(harness.startSeveral).not.toHaveBeenCalled();

        await user.click(screen.getByRole("button", { name: "Send anyway" }));
        await waitFor(() => expect(useChatUIStore.getState().composerText).toBe(""));

        expect(harness.startSeveral).toHaveBeenCalledWith(agents, expect.anything());
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it.each([
        ["typed", (text: string) => useChatUIStore.getState().editComposerText(text), true],
        ["that the app put in", (text: string) => useChatUIStore.getState().setComposerText(text), undefined],
    ])("starts each agent with a message %s, and says whether the person typed it", async (_name, write, typed) => {
        write("fix the bug");
        renderComposer({ offersAgents: true });
        await userEvent.click(screen.getByRole("button", { name: "Send" }));
        await waitFor(() => expect(harness.startSeveral).toHaveBeenCalledTimes(1));

        const [, options] = harness.startSeveral.mock.calls[0] as unknown as [unknown, { start: (agent: unknown) => Promise<unknown> }];

        harness.saves.length = 0;
        void options.start(agents[0]);
        await waitFor(() => expect(harness.saves).toHaveLength(1));

        const input = harness.saves.at(-1) as { text: string; typed?: boolean };

        expect(input).toMatchObject({ agentKey: "claude", text: "fix the bug" });
        expect(input.typed).toBe(typed);
    });

    it("leaves other chats free to send while the agents start, and starts nobody twice", async () => {
        const user = userEvent.setup();
        const starts = deferred();

        harness.startSeveral.mockImplementationOnce(async () => {
            await starts.promise;

            return [];
        });
        useChatUIStore.getState().setComposerText("fix the bug");
        renderComposer({ offersAgents: true });
        await user.click(screen.getByRole("button", { name: "Send" }));
        await user.click(screen.getByRole("button", { name: "Send" }));

        expect(useChatUIStore.getState().isSubmitting).toBe(false);
        expect(harness.startSeveral).toHaveBeenCalledTimes(1);

        await act(async () => starts.resolve());
        await waitFor(() => expect(useChatUIStore.getState().composerText).toBe(""));
    });

    it("sends a text from the desktop app's Quick Composer to the cloud, and keeps the choice for the next message", async () => {
        renderComposer({ offersAgents: true });
        act(() => requestComposerSubmit({ text: "from outside" }));
        await waitFor(() => expect(harness.sendMessage).toHaveBeenCalledWith("from outside", [], { draftFrom: "shellLink" }));

        expect(harness.startSeveral).not.toHaveBeenCalled();
        expect(useFanOutStore.getState().pick?.agents).toStrictEqual(agents);
    });

    it("does not offer hands-free mode, which sends to the cloud, and says why", () => {
        renderComposer({ offersAgents: true });
        expect(screen.getByTestId("voice").textContent).toContain("sends to the cloud");

        act(() => useFanOutStore.setState({ pick: undefined }));
        expect(screen.getByTestId("voice").textContent).toBe("");
    });

    it("sends as always from a composer that offers no choice of agents, as on the public pages", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText("hello");
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Send" }));

        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
        expect(harness.startSeveral).not.toHaveBeenCalled();
    });

    it("keeps a message with a file, and says why, instead of sending it without the file", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().setComposerText("look at this");
        useChatUIStore.getState().addAttachment(new File(["x"], "a.txt", { type: "text/plain" }));
        renderComposer({ offersAgents: true });
        await user.click(screen.getByRole("button", { name: "Send" }));

        expect(harness.showInfo).toHaveBeenCalledWith(expect.stringContaining("take no files"), expect.anything());
        expect(harness.startSeveral).not.toHaveBeenCalled();
        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(useChatUIStore.getState().composerText).toBe("look at this");
    });
});
