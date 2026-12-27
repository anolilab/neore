// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act, Profiler, useEffect, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatComposer } from "./chat-composer";
import type { DraftStore } from "./draft-store";
import { createDraftStore } from "./draft-store";
import type { Suggestion } from "./suggested-prompt/use-suggested-prompt";

/** The system's motion setting and the animation the box asks for when it opens or closes. */
const motion = vi.hoisted(() => {
    return { configureNext: vi.fn(), isReduced: false };
});

// The native primitives as plain DOM elements: what is measured here is which components render, not how they look.
// eslint-disable-next-line no-restricted-syntax -- react-native's primitives cannot load in Node; there is nothing to inject
vi.mock(import("react-native"), () => ({
    // iOS: the newline may come before the submit, so the tests can send both orders.
    AccessibilityInfo: {
        addEventListener: () => {
            return { remove: () => {} };
        },
        isReduceMotionEnabled: async () => motion.isReduced,
    },
    LayoutAnimation: { configureNext: motion.configureNext },
    Platform: { OS: "ios" },
    Pressable: ({ accessibilityHint, accessibilityLabel, children, disabled, onPress }: { accessibilityHint?: string; accessibilityLabel?: string; children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button aria-label={accessibilityLabel} data-hint={accessibilityHint} disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
    ),
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    useWindowDimensions: () => {
        return { fontScale: 1 };
    },
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}) as never);

/** What the composer gives the keyboard wrapper's input, which the tests read and call. */
interface KeyboardInputProps {
    onBlur?: () => void;
    onFocus?: () => void;
    onSubmitEditing?: (event: { nativeEvent: { text: string } }) => void;
    submitBehavior?: string;
}

const keyboard = vi.hoisted(() => {
    return { props: undefined as KeyboardInputProps | undefined };
});

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-crypto"), () => ({ getRandomValues: (values: Uint32Array) => values } as never));

// eslint-disable-next-line no-restricted-syntax -- the keyboard wrapper is a native view; the box is a plain textarea here, and the wrapper's own events are called by the tests
vi.mock(import("react-native-external-keyboard"), () => ({
    K: {
        Input: ({
            accessibilityLabel,
            onBlur,
            onChangeText,
            onFocus,
            onSubmitEditing,
            submitBehavior,
            value,
        }: KeyboardInputProps & { accessibilityLabel: string; onChangeText: (text: string) => void; value: string }) => {
            keyboard.props = { onSubmitEditing, submitBehavior };

            return <textarea aria-label={accessibilityLabel} onBlur={onBlur} onChange={(event) => onChangeText(event.target.value)} onFocus={onFocus} value={value} />;
        },
    },
}) as never);

const dictation = vi.hoisted(() => {
    return {
        finish: vi.fn(async () => {}),
        onText: undefined as ((text: string) => void) | undefined,
        phase: "idle" as "idle" | "recording",
    };
});

// eslint-disable-next-line no-restricted-syntax -- the recorder and the speech recognizer are native modules that cannot load in Node
vi.mock(import("../voice/use-dictation"), () => {
    return {
        useDictation: ({ onText }: { onText: (text: string) => void }) => {
            dictation.onText = onText;

            return {
                discard: async () => {},
                error: undefined,
                finish: dictation.finish,
                isHandsFree: false,
                phase: dictation.phase,
                progress: () => {
                    return { isPaused: false, limitSeconds: 600, seconds: 0 };
                },
                release: async () => {},
                retry: async () => {},
                start: async () => {},
                willGoOnAway: true,
            };
        },
    };
});

// eslint-disable-next-line no-restricted-syntax -- see above: the voice controls only matter on a device
vi.mock(import("../voice/voice-button"), () => {
    return { VoiceBar: () => <span />, VoiceButton: () => <span /> };
});

/** Commits of the message list. It is no memo, so it renders exactly when the screen around it does. */
const renders = { list: 0 };
/** The store of the screen rendered last, so a test can write to it as the screen's send does. */
const rendered: { store?: DraftStore } = {};

const countListRender = () => {
    renders.list += 1;
};

const keepStore = (store: DraftStore) => {
    rendered.store = store;
};

/** Stands in for the message list. */
const MessageList = () => <ul />;

const noClient = () => {
    throw new Error("No secret is saved in these tests.");
};

/** The chat screen's wiring: it owns the draft store, the composer subscribes to it. */
const ChatScreen = ({ attach, hasFiles, isSendBlocked = false, onSend, onStop, sendReason, suggestion }: Pick<ComponentProps<typeof ChatComposer>, "attach" | "hasFiles"> & { isSendBlocked?: boolean; onSend: () => void; onStop?: () => void; sendReason?: string; suggestion?: Suggestion }) => {
    const [draft] = useState(createDraftStore);

    useEffect(() => {
        keepStore(draft);
    }, [draft]);

    return (
        <>
            <Profiler id="message-list" onRender={countListRender}>
                <MessageList />
            </Profiler>
            <ChatComposer attach={attach} client={noClient} control={{ disabled: false, reason: undefined }} draft={draft} hasFiles={hasFiles} isSendBlocked={isSendBlocked} isShown onSend={onSend} safeBottom={0} sendReason={sendReason} stop={onStop && { control: { disabled: false, reason: undefined }, isStopping: false, onStop }} suggestion={suggestion} />
        </>
    );
};

const mounted: { container?: HTMLElement; root?: Root } = {};

const mount = (onSend: () => void, isSendBlocked = false) => {
    act(() => {
        mounted.root?.render(<ChatScreen isSendBlocked={isSendBlocked} onSend={onSend} />);
    });
};

const messageBox = (): HTMLTextAreaElement => {
    const box = mounted.container?.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message']");

    if (!box) {
        throw new Error("The message box is not on screen.");
    }

    return box;
};

/** The keyboard wrapper's report of a hardware Enter without Shift. */
const submitEditing = () => {
    act(() => {
        keyboard.props?.onSubmitEditing?.({ nativeEvent: { text: messageBox().value } });
    });
};

/** Types as a person does: the browser sets the value, then reports the input, which React turns into `onChange`. */
const typeInto = (box: HTMLTextAreaElement, value: string) => {
    act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, value);
        box.dispatchEvent(new Event("input", { bubbles: true }));
    });
};

const sendControl = (): HTMLButtonElement | null => mounted.container?.querySelector<HTMLButtonElement>("button[aria-label='Send']") ?? null;
const secretControl = (): HTMLButtonElement | null => mounted.container?.querySelector<HTMLButtonElement>("button[aria-label='Add a secret']") ?? null;
/** Whether the box shows its open form: the row with the secret and the send controls. */
const isOpen = (): boolean => secretControl() !== null;

const focusBox = () => {
    act(() => {
        messageBox().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
};

const blurBox = () => {
    act(() => {
        messageBox().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
};

describe(ChatComposer, () => {
    beforeEach(() => {
        renders.list = 0;
        // React reads this to allow `act` outside a testing library.
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
    });

    it("re-renders neither the screen nor its message list while typing", () => {
        mount(() => {});

        const box = messageBox();

        for (const text of ["H", "He", "Hel", "Hell", "Hello"]) {
            typeInto(box, text);
        }

        expect(box.value).toBe("Hello");
        expect(rendered.store?.get()).toBe("Hello");
        expect(renders.list).toBe(1);
    });

    it("puts dictated words into the draft without re-rendering the screen", () => {
        mount(() => {});
        typeInto(messageBox(), "Note:");

        act(() => {
            dictation.onText?.("buy milk");
        });

        expect(rendered.store?.get()).toBe("Note: buy milk");
        expect(messageBox().value).toBe("Note: buy milk");
        expect(renders.list).toBe(1);
    });

    it("shows a draft the screen writes, as a cleared box after a send or a prompt given back", () => {
        const onSend = vi.fn();

        mount(onSend);
        typeInto(messageBox(), "Hi");
        act(() => {
            [...mounted.container?.querySelectorAll("button") ?? []].find((button) => button.getAttribute("aria-label") === "Send")?.click();
        });

        expect(onSend).toHaveBeenCalledOnce();

        act(() => {
            rendered.store?.set("");
        });

        expect(messageBox().value).toBe("");

        act(() => {
            rendered.store?.set("given back");
        });

        expect(messageBox().value).toBe("given back");
        expect(renders.list).toBe(1);
    });

    it("ends a running recording on a hardware Enter, and sends nothing", () => {
        const onSend = vi.fn();

        dictation.phase = "recording";
        mount(onSend);
        typeInto(messageBox(), "Note:");
        submitEditing();
        typeInto(messageBox(), "Note:\n");
        dictation.phase = "idle";

        expect(dictation.finish).toHaveBeenCalledOnce();
        expect(onSend).not.toHaveBeenCalled();
        expect(messageBox().value).toBe("Note:");
    });

    it("offers the camera, photos and files behind one button, and closes them on a choice", () => {
        const onPick = vi.fn();
        const labels = () => [...mounted.container?.querySelectorAll("button") ?? []].map((button) => button.getAttribute("aria-label") ?? button.textContent);
        const press = (label: string) => {
            act(() => {
                [...mounted.container?.querySelectorAll("button") ?? []].find((button) => (button.getAttribute("aria-label") ?? button.textContent) === label)?.click();
            });
        };
        const show = (isDisabled: boolean) => {
            act(() => {
                mounted.root?.render(<ChatScreen attach={{ isDisabled, onPick }} onSend={() => {}} />);
            });
        };

        show(false);
        press("Add a photo or file");

        expect(labels()).toStrictEqual(expect.arrayContaining(["Take photo", "Photos", "Files"]));

        show(true);

        expect(labels()).not.toContain("Photos");

        show(false);
        press("Files");

        expect(onPick).toHaveBeenCalledExactlyOnceWith("files");
        expect(labels()).not.toContain("Photos");
    });

    it("keeps Send beside Stop while files are attached, with no text", () => {
        const sendButton = () => sendControl();

        act(() => {
            mounted.root?.render(<ChatScreen onSend={() => {}} onStop={() => {}} />);
        });

        expect(sendButton()).toBeNull();

        act(() => {
            mounted.root?.render(<ChatScreen hasFiles onSend={() => {}} onStop={() => {}} />);
        });

        expect(sendButton()).not.toBeNull();
    });
});

describe("while a reply runs", () => {
    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
    });

    const buttons = (): string[] => [...mounted.container?.querySelectorAll("button:not([aria-label='Add a secret'])") ?? []].map((button) => button.getAttribute("aria-label") ?? "");

    it("shows Stop on top, and Send beside dictate only while it could send the typed text", () => {
        const onStop = vi.fn();

        act(() => {
            mounted.root?.render(<ChatScreen onSend={() => {}} onStop={onStop} />);
        });

        expect(buttons()).toStrictEqual(["Stop reply"]);

        act(() => {
            mounted.container?.querySelector<HTMLButtonElement>("button[aria-label='Stop reply']")?.click();
        });

        expect(onStop).toHaveBeenCalledOnce();

        typeInto(messageBox(), "Also this");

        expect(buttons()).toStrictEqual(["Stop reply", "Send"]);

        act(() => {
            mounted.root?.render(<ChatScreen isSendBlocked onSend={() => {}} onStop={onStop} />);
        });

        expect(buttons()).toStrictEqual(["Stop reply"]);
    });
});

describe("a hardware keyboard's Enter", () => {
    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
    });

    /** The chat screen's send: it reads the draft and clears it. */
    const sendFromDraft = (sent: string[]) => () => {
        sent.push(rendered.store?.get().trim() ?? "");
        rendered.store?.set("");
    };

    it("sends the message once and leaves the box empty, whichever of the submit and the newline comes first", () => {
        const sent: string[] = [];

        mount(sendFromDraft(sent));
        typeInto(messageBox(), "Hello");
        submitEditing();
        typeInto(messageBox(), "Hello\n");

        expect(sent).toStrictEqual(["Hello"]);
        expect(messageBox().value).toBe("");

        typeInto(messageBox(), "Again");
        typeInto(messageBox(), "Again\n");
        submitEditing();

        expect(sent).toStrictEqual(["Hello", "Again"]);
        expect(messageBox().value).toBe("");
    });

    it("keeps a newline that comes with no submit, as Shift+Enter and the on-screen Return key do", () => {
        const onSend = vi.fn();

        mount(onSend);
        typeInto(messageBox(), "one");
        typeInto(messageBox(), "one\n");
        typeInto(messageBox(), "one\ntwo");

        expect(onSend).not.toHaveBeenCalled();
        expect(messageBox().value).toBe("one\ntwo");
    });

    it("sends nothing and loses no text while a send is blocked", () => {
        const onSend = vi.fn();

        mount(onSend, true);
        typeInto(messageBox(), "Hold on");
        submitEditing();
        typeInto(messageBox(), "Hold on\n");

        expect(onSend).not.toHaveBeenCalled();
        expect(messageBox().value).toBe("Hold on");
        expect(rendered.store?.get()).toBe("Hold on");
    });

    it("leaves the on-screen Return key to insert a newline by asking the box for the newline behavior", () => {
        mount(() => {});

        expect(keyboard.props?.submitBehavior).toBe("newline");
    });
});

describe(createDraftStore, () => {
    it("tells subscribers only about a change", () => {
        const store = createDraftStore();
        const listener = vi.fn();
        const unsubscribe = store.subscribe(listener);

        store.set("a");
        store.set("a");
        store.set((current) => `${current}b`);
        unsubscribe();
        store.set("c");

        expect(listener).toHaveBeenCalledTimes(2);
        expect(store.get()).toBe("c");
    });
});

describe("the suggested next prompt", () => {
    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
    });

    const suggestion: Suggestion = { prompt: "Add a test for it", replyId: "a1" };
    const type = (value: string) => {
        act(() => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(messageBox(), value);
            messageBox().dispatchEvent(new Event("input", { bubbles: true }));
        });
    };
    const offer = (offered: Suggestion | undefined, onSend: () => void = () => {}) => {
        act(() => {
            mounted.root?.render(<ChatScreen onSend={onSend} suggestion={offered} />);
        });
    };
    const chip = () => mounted.container?.querySelector<HTMLButtonElement>("button[aria-label='Suggested next message: Add a test for it']");

    it("puts it in the box on a press, marked as not typed, and sends nothing", () => {
        const onSend = vi.fn<() => void>();

        offer(suggestion, onSend);
        act(() => {
            chip()?.click();
        });

        expect(messageBox().value).toBe("Add a test for it");
        expect(rendered.store?.draftFrom()).toBe("suggestion");
        expect(onSend).not.toHaveBeenCalled();
        expect(chip()).toBeNull();
    });

    it.each([
        ["a space", " "],
        ["a full-width space", "\u{3000}"],
    ])("takes it on %s in the empty box, and only there", (_name, space) => {
        offer(suggestion);
        type(space);

        expect(messageBox().value).toBe("Add a test for it");

        type("");
        type(space);

        expect(messageBox().value).toBe(space);
    });

    it("does not come back once the person typed something of their own, until a newer reply brings one", () => {
        offer(suggestion);
        type("No, ");
        type("");

        // The same suggestion after a send that failed: a new object, not a new suggestion.
        offer(undefined);
        offer({ ...suggestion });

        expect(chip()).toBeNull();

        offer({ ...suggestion, replyId: "a2" });

        expect(chip()).not.toBeNull();
    });
});

describe("the box at rest and open", () => {
    beforeEach(() => {
        motion.configureNext.mockClear();
        motion.isReduced = false;
        dictation.phase = "idle";
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
    });

    it("is one line at rest: no secret and no send control", () => {
        mount(() => {});

        expect(isOpen()).toBe(false);
        expect(sendControl()).toBeNull();
    });

    it("opens when the field takes focus, and closes on blur only while it is empty", () => {
        mount(() => {});
        focusBox();

        expect(isOpen()).toBe(true);
        expect(sendControl()?.disabled).toBe(true);

        blurBox();

        expect(isOpen()).toBe(false);

        focusBox();
        typeInto(messageBox(), "Hello");
        blurBox();

        expect(isOpen()).toBe(true);
        expect(sendControl()?.disabled).toBe(false);

        typeInto(messageBox(), "");

        expect(isOpen()).toBe(false);
    });

    it("opens on a draft that was saved", () => {
        mount(() => {});
        act(() => {
            rendered.store?.set("from last time");
        });

        expect(isOpen()).toBe(true);
    });

    it("opens with an attachment, and keeps Send for it with no text", () => {
        act(() => {
            mounted.root?.render(<ChatScreen hasFiles onSend={() => {}} />);
        });

        expect(isOpen()).toBe(true);
        expect(sendControl()?.disabled).toBe(false);
    });

    it("opens while dictation runs, and closes when it ends", () => {
        dictation.phase = "recording";
        mount(() => {});

        expect(isOpen()).toBe(true);

        dictation.phase = "idle";
        mount(() => {});

        expect(isOpen()).toBe(false);
    });

    it("keeps the same field element, with its draft, across opening and closing", () => {
        mount(() => {});

        const box = messageBox();

        focusBox();
        typeInto(box, "Hello");

        expect(messageBox()).toBe(box);
        expect(isOpen()).toBe(true);

        typeInto(box, "");
        blurBox();

        expect(messageBox()).toBe(box);
        expect(isOpen()).toBe(false);
    });

    it("greys Send while it cannot send, and gives the reason as its hint", () => {
        act(() => {
            mounted.root?.render(<ChatScreen isSendBlocked onSend={() => {}} sendReason="You are offline." />);
        });
        typeInto(messageBox(), "Hello");

        expect(sendControl()?.disabled).toBe(true);
        expect(sendControl()?.dataset.hint).toBe("You are offline.");
    });

    it("shows Replying and Stop at rest and open, with Send only once there is something to send", () => {
        const onStop = vi.fn();

        act(() => {
            mounted.root?.render(<ChatScreen onSend={() => {}} onStop={onStop} />);
        });

        expect(mounted.container?.textContent).toContain("Replying");
        expect(isOpen()).toBe(false);
        expect(sendControl()).toBeNull();

        focusBox();

        expect(mounted.container?.textContent).toContain("Replying");
        expect(mounted.container?.querySelector("button[aria-label='Stop reply']")).not.toBeNull();
        expect(sendControl()).toBeNull();

        typeInto(messageBox(), "Also this");

        expect(sendControl()).not.toBeNull();
    });

    it("animates opening and closing for text, but leaves a change of focus to the keyboard's own animation", async () => {
        mount(() => {});
        await act(async () => {});
        focusBox();
        blurBox();

        expect(motion.configureNext).not.toHaveBeenCalled();

        typeInto(messageBox(), "Hello");

        expect(motion.configureNext).toHaveBeenCalledOnce();

        typeInto(messageBox(), "");

        expect(motion.configureNext).toHaveBeenCalledTimes(2);
    });

    it("does not animate when the system asks for less motion", async () => {
        motion.isReduced = true;
        mount(() => {});
        await act(async () => {});
        typeInto(messageBox(), "Hello");

        expect(isOpen()).toBe(true);

        typeInto(messageBox(), "");

        expect(isOpen()).toBe(false);
        expect(motion.configureNext).not.toHaveBeenCalled();
    });
});
