// @vitest-environment jsdom

/** "Add to this turn" through the real composer and its secrets review: what the box, the review and the hook do together. */
import type { HostSendResult } from "@neore/client-runtime";
import type { ReactNode } from "react";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatComposer } from "../chat-composer";
import { createDraftStore } from "../draft-store";
import type { SecretClient } from "../secrets/save-secret";
import { secretText } from "../secrets/text";
import type { SavedDraftSource } from "../use-saved-draft";
import type { AddToTurnClient } from "./add-to-turn";
import { steerWords, useAddToTurn } from "./add-to-turn";
import { AddedToTurnNotice } from "./added-to-turn-notice";
import { hostRunText } from "./text";

/** Built here, so no key stands in the source. */
const KEY = `sk-ant-api03-${"aB3dE5fG7h".repeat(4)}`;

const dictation = vi.hoisted(() => {
    return { onText: undefined as ((heard: string) => void) | undefined };
});

// eslint-disable-next-line no-restricted-syntax -- react-native's primitives cannot load in Node; there is nothing to inject
vi.mock(import("react-native"), () => {
    const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;

    return {
        AccessibilityInfo: {
            addEventListener: () => {
                return { remove: () => {} };
            },
            announceForAccessibility: () => {},
            isReduceMotionEnabled: async () => true,
        },
        AppState: { addEventListener: () => { return { remove: () => {} }; }, currentState: "active" },
        KeyboardAvoidingView: Box,
        LayoutAnimation: { configureNext: () => {} },
        Modal: Box,
        Platform: { OS: "ios" },
        Pressable: ({ accessibilityLabel, children, disabled, onPress }: { accessibilityLabel?: string; children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
        ),
        ScrollView: Box,
        Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
        TextInput: ({ accessibilityLabel, onChangeText, secureTextEntry, value }: { accessibilityLabel: string; onChangeText: (text: string) => void; secureTextEntry?: boolean; value: string }) => (
            <input aria-label={accessibilityLabel} onChange={(event) => onChangeText(event.target.value)} type={secureTextEntry ? "password" : "text"} value={value} />
        ),
        useWindowDimensions: () => {
            return { fontScale: 1 };
        },
        View: Box,
    } as never;
});

// eslint-disable-next-line no-restricted-syntax -- the keyboard wrapper is a native view
vi.mock(import("react-native-external-keyboard"), () => ({
    K: {
        Input: ({ accessibilityLabel, onBlur, onChangeText, onFocus, value }: { accessibilityLabel: string; onBlur?: () => void; onChangeText: (text: string) => void; onFocus?: () => void; value: string }) => (
                <textarea aria-label={accessibilityLabel} onBlur={onBlur} onChange={(event) => onChangeText(event.target.value)} onFocus={onFocus} value={value} />
        ),
    },
} as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-crypto"), () => ({ getRandomValues: (values: Uint32Array<ArrayBuffer>) => crypto.getRandomValues(values), randomUUID: () => crypto.randomUUID() } as never));

// eslint-disable-next-line no-restricted-syntax -- the recorder is a native module
vi.mock(import("../../voice/use-dictation"), () => {
    const voice = { error: undefined, finish: async () => {}, phase: "idle", start: async () => {} };

    return {
        useDictation: ({ onText }: { onText: (heard: string) => void }) => {
            dictation.onText = onText;

            return voice;
        },
    } as never;
});

// eslint-disable-next-line no-restricted-syntax -- see above
vi.mock(import("../../voice/voice-button"), () => ({ VoiceBar: () => null, VoiceButton: () => null } as never));

const words = secretText("en");
const text = hostRunText("en");
const STEERS = { groups: { turns: { followUp: { kind: "steer" } } }, reportedAt: 1, version: 1 };

describe("adding to the turn through the box and its review", () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const posts: { requestId: string; text: string }[] = [];
    const answers: (HostSendResult | Promise<HostSendResult>)[] = [];
    const saved: (string | undefined)[] = [];
    const ordinary: string[] = [];
    const secretClient = { mutation: vi.fn().mockResolvedValue({ saved: true }), query: vi.fn().mockResolvedValue({ mcpServers: [] }) } as unknown as SecretClient;
    const turnClient = (): AddToTurnClient =>
        ({
            query: async () => "delivered",
            subscribe: (_ref: unknown, _args: unknown, onValue: (value: unknown) => void) => {
                onValue(STEERS);

                return () => {};
            },
        }) as never;
    const draft = { current: createDraftStore() };
    const savedDraft: SavedDraftSource = {
        canSave: () => true,
        delayMs: 10,
        isDuplicate: () => false,
        key: "chat-1",
        storage: {
            load: async () => undefined,
            save: async (_key: string, value: { text: string } | undefined) => {
                saved.push(value?.text);
            },
        },
    };

    const Screen = ({ isRunning = true, withSaved = false }: { isRunning?: boolean; withSaved?: boolean }) => {
        const [store] = useState(() => draft.current);
        const control = { disabled: false, reason: undefined };
        const addToTurn = useAddToTurn({
            announce: () => {},
            client: turnClient,
            control,
            draft: store,
            isStageRunning: isRunning,
            isTurnRunning: isRunning,
            post: async (input) => {
                posts.push({ requestId: input.requestId, text: input.text });

                return await answers.shift() ?? { ok: true };
            },
            text,
            threadId: "t1",
        });

        return (
            <>
                <AddedToTurnNotice
                    notice={addToTurn.notice}
                    onDismissNotice={addToTurn.dismissNotice}
                    onDismissReturned={addToTurn.dismissReturned}
                    onPutBack={addToTurn.putBack}
                    returned={addToTurn.returned}
                    text={text}
                />
                <ChatComposer
                    addToTurn={addToTurn.composerAction()}
                    client={() => secretClient}
                    control={control}
                    draft={store}
                    inFlightWords={addToTurn.inFlight}
                    isSendBlocked={false}
                    isShown
                    onAddAfterReview={() => {
                        addToTurn.add();
                    }}
                    onSend={() => {
                        addToTurn.sendOrAdd(() => {
                            ordinary.push(draft.current.get());
                        });
                    }}
                    safeBottom={0}
                    savedDraft={withSaved ? savedDraft : undefined}
                    sendReason={undefined}
                    stop={{ control, isStopping: false, onStop: () => {} }}
                />
            </>
        );
    };

    const content = () => mounted.container.textContent ?? "";
    const button = (label: string) => [...mounted.container.querySelectorAll("button")].find((entry) => (entry.getAttribute("aria-label") ?? entry.textContent ?? "").includes(label));
    const type = (value: string) => {
        act(() => {
            const field = mounted.container.querySelector("textarea");

            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, value);
            field?.dispatchEvent(new Event("input", { bubbles: true }));
        });
    };
    const open = () => {
        act(() => {
            mounted.container.querySelector("textarea")?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        });
    };
    const press = async (label: string) => {
        await act(async () => {
            button(label)?.click();
            await Promise.resolve();
            await Promise.resolve();
        });
    };

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        steerWords.clear();
        posts.length = 0;
        answers.length = 0;
        saved.length = 0;
        ordinary.length = 0;
        draft.current = createDraftStore();
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
    });

    it("adds the words that came out of the review, as the review made them", async () => {
        act(() => {
            mounted.root.render(<Screen />);
        });
        type(`Use ${KEY} for this`);
        open();
        await press("Add to this turn");

        expect(posts).toEqual([]);

        await press(words.continueAndSend);

        expect(posts).toEqual([{ requestId: expect.any(String), text: "Use I saved my Anthropic API key. for this" }]);
        expect(draft.current.get()).toBe("");
    });

    it("tells the person, and keeps the words, when the turn ended while the review was open", async () => {
        act(() => {
            mounted.root.render(<Screen />);
        });
        type(`Use ${KEY} for this`);
        open();
        await press("Add to this turn");
        act(() => {
            mounted.root.render(<Screen isRunning={false} />);
        });
        await press(words.continueAndSend);

        expect(posts).toEqual([]);
        expect(content()).toContain(text.turn_not_running);
        expect(draft.current.get()).toContain("I saved my Anthropic API key.");
    });

    it("keeps the words of an add that is out from the draft that is saved for the chat", async () => {
        const gate = Promise.withResolvers<HostSendResult>();

        answers.push(gate.promise);
        act(() => {
            mounted.root.render(<Screen withSaved />);
        });
        // The saved draft is read before the box is kept: typing counts as a change after that.
        await act(async () => {
            await Promise.resolve();
        });
        type("go left");
        open();
        await press("Add to this turn");
        // The chat is left while the add is out: what is written for it must not hold the words.
        act(() => {
            mounted.root.unmount();
        });

        // The write is queued behind a promise: let it run.
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });

        // Nothing written for the chat holds the words.
        expect(saved.filter((value) => value?.includes("go left"))).toEqual([]);

        await act(async () => {
            gate.resolve({ callId: "call-1", ok: true });
            await Promise.resolve();
        });
        mounted.root = createRoot(mounted.container);
    });

    it("keeps the words for the chat again when the add is refused and they stay in the box", async () => {
        const gate = Promise.withResolvers<HostSendResult>();
        const later = async () => {
            await act(async () => {
                await new Promise((resolve) => {
                    setTimeout(resolve, 40);
                });
            });
        };

        answers.push(gate.promise);
        act(() => {
            mounted.root.render(<Screen withSaved />);
        });
        await act(async () => {
            await Promise.resolve();
        });
        type("go left");
        open();
        await press("Add to this turn");
        // The keeper writes the box while the request is out, without the words.
        await later();
        await act(async () => {
            gate.resolve({ error: "unreachable", ok: false });
            await Promise.resolve();
        });
        await later();

        expect(draft.current.get()).toBe("go left");
        expect(saved.at(-1)).toBe("go left");
    });

    it("sends words that may be in the turn already alone, under their id, when Send is pressed with more in the box", async () => {
        answers.push({ error: "unreachable", ok: false }, { callId: "call-1", ok: true });
        act(() => {
            mounted.root.render(<Screen />);
        });
        type("go left");
        open();
        await press("Add to this turn");

        type("go left\n\nand then right");
        await press("Send");

        expect(ordinary).toEqual([]);
        expect(posts).toHaveLength(2);
        expect(posts[1]).toEqual({ requestId: posts[0]?.requestId, text: "go left" });
        expect(draft.current.get()).toBe("and then right");

        // What is left is an ordinary message.
        await press("Send");

        expect(ordinary).toEqual(["and then right"]);
        expect(posts).toHaveLength(2);
    });
});
