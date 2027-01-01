// @vitest-environment jsdom

/** A secret in the message box: it never reaches the draft or the message, and is saved where the agent uses it. */
import type { ReactNode } from "react";
import { act, useEffect, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatComposer } from "../chat-composer";
import type { DraftStore } from "../draft-store";
import { createDraftStore } from "../draft-store";
import type { SecretClient } from "./save-secret";
import { secretText } from "./text";

/** Built here, so no key stands in the source. */
const KEY = `sk-ant-api03-${"aB3dE5fG7h".repeat(4)}`;
const TOKEN = /\[secret-\w+\]/u;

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
vi.mock(import("expo-crypto"), () => ({ getRandomValues: (values: Uint32Array<ArrayBuffer>) => crypto.getRandomValues(values) } as never));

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

describe("a secret in the message box", () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const wiring: { draft?: DraftStore } = {};
    const sent: string[] = [];
    const mutation = vi.fn<(...args: unknown[]) => Promise<unknown>>();
    const query = vi.fn<() => Promise<unknown>>();
    const secretClient = { mutation, query } as unknown as SecretClient;
    const client = () => secretClient;
    const keepDraft = (draft: DraftStore) => {
        wiring.draft = draft;
    };

    const added: string[] = [];

    const Screen = ({ initial, isShown = true, withAdd = false }: { initial?: string; isShown?: boolean; withAdd?: boolean }) => {
        const [draft] = useState(() => createDraftStore(initial));

        useEffect(() => {
            keepDraft(draft);
        }, [draft]);

        const addWords = () => {
            added.push(draft.get());
            draft.set("");
        };

        return (
            <ChatComposer
                {...(withAdd && {
                    addToTurn: {
                        control: { disabled: false, reason: undefined },
                        isAdding: false,
                        label: "Add to this turn",
                        onAdd: addWords,
                    },
                    stop: { control: { disabled: false, reason: undefined }, isStopping: false, onStop: () => {} },
                })}
                client={client}
                control={{ disabled: false, reason: undefined }}
                draft={draft}
                isSendBlocked={false}
                isShown={isShown}
                {...(withAdd && { onAddAfterReview: addWords })}
                onSend={() => {
                    sent.push(draft.get());
                    draft.set("");
                }}
                safeBottom={0}
                sendReason={undefined}
            />
        );
    };

    const content = () => mounted.container.textContent ?? "";
    const button = (label: string) => [...mounted.container.querySelectorAll("button")].find((entry) => (entry.getAttribute("aria-label") ?? entry.textContent ?? "").includes(label));
    const type = (label: string, value: string) => {
        act(() => {
            const field = mounted.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label='${CSS.escape(label)}']`);

            const { prototype } = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;

            Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value);
            field?.dispatchEvent(new Event("input", { bubbles: true }));
        });
    };
    /** The box is one line until the field has focus, and its secret button is in the open form. */
    const open = () => {
        act(() => {
            mounted.container.querySelector("textarea")?.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        });
    };
    const press = async (label: string) => {
        await act(async () => {
            button(label)?.click();
            await Promise.resolve();
        });
    };

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        sent.length = 0;
        added.length = 0;
        mutation.mockReset().mockResolvedValue({ saved: true });
        query.mockReset().mockResolvedValue({ mcpServers: [{ name: "Linear", url: "https://mcp.linear.test" }] });
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
        act(() => {
            mounted.root.render(<Screen />);
        });
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
    });

    it("holds a pasted key, asks before the send, saves it, and sends the note in its place", async () => {
        type("Message", `Use ${KEY} for this`);

        expect(wiring.draft?.get()).toMatch(TOKEN);
        expect(wiring.draft?.get()).not.toContain(KEY);
        expect(content()).toContain("Secret kept out:");

        await press("Send");

        expect(sent).toStrictEqual([]);

        // Its own prefix says whose key it is.
        await press(words.continueAndSend);

        expect(mutation).toHaveBeenCalledExactlyOnceWith(expect.anything(), { use: { kind: "provider_key", provider: "anthropic" }, value: KEY }, { onlineOnly: true });
        expect(sent).toStrictEqual(["Use I saved my Anthropic API key. for this"]);
    });

    it("keeps the message, and says so, when the secret could not be saved", async () => {
        mutation.mockRejectedValue(Object.assign(new Error("Refused"), { code: "FORBIDDEN" }));
        type("Message", `Use ${KEY} for this`);
        await press("Send");
        await press(words.continueAndSend);

        expect(sent).toStrictEqual([]);
        expect(content()).toContain(words.failed);
        expect(wiring.draft?.get()).toMatch(TOKEN);

        await press(words.leaveOut);
        await press(words.continueAndSend);

        expect(sent).toStrictEqual(["Use for this"]);
    });

    it("says why a secret that is too easy to guess was not saved", async () => {
        mutation.mockRejectedValue(Object.assign(new Error("Refused"), { code: "BAD_REQUEST", data: { code: "SECRET_HEADER_WEAK" } }));
        type("Message", `Use ${KEY} for this`);
        await press("Send");
        await press(words.continueAndSend);

        expect(sent).toStrictEqual([]);
        expect(content()).toContain(words.weak);
        expect(wiring.draft?.get()).toMatch(TOKEN);

        await press(words.leaveOut);
        await press(words.continueAndSend);

        expect(sent).toStrictEqual(["Use for this"]);
    });

    it("sends it as typed only when the person says so", async () => {
        type("Message", `Use ${KEY} for this`);
        await press("Send");
        await press(words.asTyped);
        await press(words.continueAndSend);

        expect(mutation).not.toHaveBeenCalled();
        expect(sent).toStrictEqual([`Use ${KEY} for this`]);
    });

    it("saves one added by hand as a header, hidden while it is typed, and only writes the note", async () => {
        open();
        await press(words.add);
        await press(words.mcp);
        await press("Linear");
        type(words.secret, "Bearer abc123  \n");

        expect(mounted.container.querySelector(`[aria-label='${CSS.escape(words.secret)}']`)?.getAttribute("type")).toBe("password");

        await press(words.continue);

        expect(mutation).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            { expectedUrl: "https://mcp.linear.test", use: { header: "Authorization", kind: "mcp_header", server: "Linear" }, value: "Bearer abc123  " },
            { onlineOnly: true },
        );
        expect(wiring.draft?.get()).toBe("I saved the Authorization header for my Linear MCP server.");
        expect(sent).toStrictEqual([]);
    });

    describe("words added to the turn that runs", () => {
        beforeEach(() => {
            act(() => {
                mounted.root.render(<Screen withAdd />);
            });
        });

        it("asks about a secret exactly as Send does, with the same words, and adds the note in its place once decided", async () => {
            type("Message", `Use ${KEY} for this`);
            await press("Add to this turn");

            // The same review, the same words, and nothing went into the turn yet.
            expect(added).toStrictEqual([]);
            expect(content()).toContain(words.continueAndSend);

            await press(words.continueAndSend);

            expect(mutation).toHaveBeenCalledExactlyOnceWith(expect.anything(), { use: { kind: "provider_key", provider: "anthropic" }, value: KEY }, { onlineOnly: true });
            expect(added).toStrictEqual(["Use I saved my Anthropic API key. for this"]);
            expect(sent).toStrictEqual([]);
        });

        it("keeps the words out of the turn when the secret could not be saved", async () => {
            mutation.mockRejectedValue(Object.assign(new Error("Refused"), { code: "FORBIDDEN" }));
            type("Message", `Use ${KEY} for this`);
            await press("Add to this turn");
            await press(words.continueAndSend);

            expect(added).toStrictEqual([]);
            expect(content()).toContain(words.failed);
        });

        it("adds an ordinary message at once, and a plain Send still sends", async () => {
            type("Message", "Go left instead");
            await press("Add to this turn");

            expect(added).toStrictEqual(["Go left instead"]);

            type("Message", "Then run the tests");
            await press("Send");

            expect(sent).toStrictEqual(["Then run the tests"]);
        });
    });

    it("sends an ordinary message at once", async () => {
        type("Message", "Fix the failing build");
        await press("Send");

        expect(sent).toStrictEqual(["Fix the failing build"]);
    });

    it("opens a second review with its own rows when more is found once the first is decided", async () => {
        type("Message", `OPENAI_API_KEY=${KEY} please deploy to prod-server-01`);
        await press("Send");
        await press(words.leaveOut);
        await press(words.continueAndSend);

        // With the key gone, the word after the label reads as its value: it has a row of its own to decide.
        expect(sent).toStrictEqual([]);
        expect(content()).toContain(words.where);

        await press(words.asTyped);
        await press(words.continueAndSend);

        expect(sent).toHaveLength(1);
    });

    it("does not send words that were heard behind the review: they wait for the next message", async () => {
        type("Message", `Use ${KEY} for this`);
        await press("Send");
        act(() => dictation.onText?.("unread words"));
        await press(words.leaveOut);
        await press(words.continueAndSend);

        expect(sent).toStrictEqual(["Use for this"]);
        expect(wiring.draft?.get()).toBe("unread words");
    });

    it("holds a key in a shared text and in dictated words too", () => {
        act(() => {
            mounted.root.render(<Screen initial={`Use ${KEY}`} key="shared" />);
        });

        expect(wiring.draft?.get()).toMatch(TOKEN);

        act(() => wiring.draft?.set(""));
        act(() => dictation.onText?.(`The key is ${KEY}`));

        expect(wiring.draft?.get()).toMatch(TOKEN);
        expect(wiring.draft?.get()).not.toContain(KEY);
    });

    it("closes the review when another screen comes to the front", async () => {
        type("Message", `Use ${KEY} for this`);
        await press("Send");
        act(() => {
            mounted.root.render(<Screen isShown={false} />);
        });

        expect(content()).not.toContain(words.reviewTitle);
        expect(wiring.draft?.get()).toMatch(TOKEN);
    });

    it("settles a secret that was saved while another screen came to the front", async () => {
        const { promise, resolve } = Promise.withResolvers<unknown>();

        mutation.mockReturnValueOnce(promise);
        type("Message", `Use ${KEY} for this`);
        await press("Send");
        await press(words.continueAndSend);
        act(() => {
            mounted.root.render(<Screen isShown={false} />);
        });
        await act(async () => {
            resolve({ saved: true });
            await promise;
        });

        expect(sent).toStrictEqual([]);
        await vi.waitFor(() => expect(wiring.draft?.get()).toBe("Use I saved my Anthropic API key. for this"));
    });

    it("says that the servers could not be read, and reads them again", async () => {
        query.mockRejectedValueOnce(new Error("down"));
        open();
        await press(words.add);
        await press(words.mcp);

        expect(content()).toContain(words.serversFailed);

        await press(words.serversRetry);

        expect(button("Linear")).toBeDefined();
    });

    it("lets no second secret take the place the first was just saved in", async () => {
        const second = `sk-ant-api03-${"Zx9Yw8Vu7T".repeat(4)}`;

        type("Message", `Use ${KEY} and ${second} for this`);
        await press("Send");

        const groq = () => [...mounted.container.querySelectorAll("button")].filter((entry) => entry.getAttribute("aria-label") === "Groq API key");

        act(() => groq()[1]?.click());
        mutation.mockResolvedValueOnce({ saved: true }).mockRejectedValueOnce(Object.assign(new Error("Refused"), { code: "FORBIDDEN" }));
        await press(words.continueAndSend);
        await press("Anthropic API key");

        expect(content()).toContain(words.taken);
        expect(button(words.continueAndSend)?.disabled).toBe(true);

        // Also in a review opened again.
        await press(words.cancel);
        await press("Send");

        expect(content()).toContain(words.taken);
    });
});
