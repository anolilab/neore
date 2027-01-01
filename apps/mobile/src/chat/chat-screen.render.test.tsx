// @vitest-environment jsdom

/**
 * Renders the production chat screen (`app/chat/[threadId].tsx`) with its native modules and services stubbed at the
 * module boundary, and types, sends and streams a reply through its real composer and `send`: what is measured is the
 * screen's own wiring of the draft store, the batcher, the row writes and the memoised rows, not a copy of it.
 */
import { toUIMessages } from "@neore/backend/agent/ui-messages";
import type { DiffComment } from "@neore/client-runtime";
import { composeDiffComments } from "@neore/client-runtime";
import type { ReactNode, Ref } from "react";
import { act, createElement, Fragment, useImperativeHandle } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { diffCommentsText } from "@/chat/agent-changes/comments-text";
import { agentPatches } from "@/chat/agent-changes/phone-agent-patches";
import { diffComments } from "@/chat/agent-changes/phone-diff-comments";
import type { AttachmentList } from "@/chat/attachments/attachment-list";
import { giveBackWaiting } from "@/chat/host-run/stop-host-chat";
import { hostRunText } from "@/chat/host-run/text";
import { HOST_TURN_POLL_MS } from "@/chat/host-run/use-host-turn";
import { returnedPrompts } from "@/chat/returned-prompts";
import { SESSION_STARTING_WAIT_MS, START_IN_PROGRESS_RETRY_MS } from "@/chat/start-send";
import { subAgentQuestionText } from "@/chat/sub-agent-questions/text";
import { giveBack } from "@/chat/test-returned-prompt";
import { toRow } from "@/chat/thread-messages";
import { unsentKeeper } from "@/chat/unsent-keeper";
import { STOPPED_BEFORE_SENDING_MESSAGE } from "@/chat/unsent-send";
import { createOfflineCache } from "@/offline/cache";
import { createReadAhead } from "@/offline/read-ahead";
import { ResumeContext } from "@/offline/resume-tick";
import { createTestDatabase } from "@/offline/test-database";
import { incomingShares } from "@/share-in/share-store";

import { documentTextPart } from "../../../../backend/lunora/chat/lib/attached-text";
import { fileOnlyPromptPart } from "../../../../backend/lunora/chat/lib/first-user-prompt";
import ChatScreen from "../../app/chat/[threadId]";

const harness = vi.hoisted(() => {
    return {
        /** Answers a read of an older page; each test that has older history sets it. */
        /** What the screen asked a screen reader to say, in order. */
        announcements: [] as string[],
        blurs: 0,
        /** Hands the message box dictated words, as a transcription that just ended does. */
        dictate: undefined as ((text: string) => void) | undefined,
        /** Called while a file uploads. */
        duringUpload: undefined as (() => void) | undefined,
        /** The reply stream's end, settled by the test. */
        finishReply: undefined as ((outcome: string) => void) | undefined,
        /** Frames requested by the screen, run by the test. */
        frames: [] as (() => void)[],
        /** Whether the chat has history below its newest page, which the screen fills after the paint. */
        hasOlder: false,
        /** Whether the start waits for the test (`settleStart`) instead of answering with a reply stream. */
        holdStart: false,
        /** What `getHostSession` answers: `null` for a chat that runs in the cloud. */
        hostSession: null as { status: string } | null,
        /** What a read of the running computer turn answers (`getStreamBody`). */
        hostTurn: undefined as { hostActivity?: { silentMinutes?: number; tools: { status: string; title: string }[]; waitsForServer?: true }; text: string } | undefined,
        /** Whether the chat is the screen on top. */
        isFocused: true,
        /** The keyboard's listeners by event, and what the screen asked the focused input to do. */
        keyboardListeners: {} as Record<string, () => void>,
        /** The message list's own handlers, which the native list calls, and the layout of the room around it. */
        list: {
            layout: undefined as ((event: { nativeEvent: { layout: { height: number } } }) => void) | undefined,
            onContentSizeChange: undefined as ((width: number, height: number) => void) | undefined,
            onScroll: undefined as ((event: unknown) => void) | undefined,
            onUserScroll: undefined as (() => void) | undefined,
            scrollToEnd: vi.fn(),
            scrollToKey: vi.fn<(options: { key: string }) => Promise<void>>(),
            /** How far the list is scrolled: its rows are 100 points high. */
            top: 0,
        },
        /** One entry per render of the message list: it renders exactly when the screen does. */
        listRenders: [] as number[],
        /** The screen's live queries, in the order it opened them. */
        live: [] as { name: string; onValue: (value: unknown) => void }[],
        /** What the screen wrote, by the procedure's name. */
        mutations: [] as [name: string, args: unknown][],
        /** Messages the newest page holds after its two. */
        newerMessages: [] as {
            _creationTime: number;
            error?: string;
            hostChanges?: unknown;
            hostStop?: string;
            id: string;
            parts: { text: string; type: string }[];
            role: string;
            status: string;
            userId?: string;
        }[],
        /** Holds a read of the newest page until it resolves, when a test sets it. */
        newestPageGate: undefined as (() => Promise<void>) | undefined,
        /** Set when a newest page was handed back, after its gate: the read has landed. */
        newestPageServed: false,
        /** How many reads of the newest page were asked for. */
        newestReads: 0,
        olderPage: async (_cursor: string): Promise<unknown> => { throw new Error("This test has no older page."); },
        /** The delta handler the screen gave the stream. */
        onDelta: undefined as ((delta: { reasoning: string; text: string }) => void) | undefined,
        /** Called when a newest page was handed back: a test awaits it instead of polling for the flag. */
        onNewestServed: undefined as (() => void) | undefined,
        /** The arguments of the last read of a page. */
        pageArgs: undefined as unknown,
        /** What the picker hands over, once a test lets it (`settlePick`). */
        pickedFiles: [] as { name: string; type: string; uri: string }[],
        /** The route's `share` param: the share a new chat opens with. */
        routeShare: undefined as string | undefined,
        /** The route's thread id: `new` opens a chat that has none yet. */
        routeThreadId: "t1",
        /** The route's `unsaved` param: the key of the unsaved chat a list entry reopens. */
        routeUnsaved: undefined as string | undefined,
        /** What the lookup of a saved send answers. */
        savedStart: { outcome: "none" } as { outcome: string; threadId?: string },
        /** The `clientMessageId` the lookup answers `savedStart` for: any other id was never saved. */
        savedStartFor: undefined as string | undefined,
        /** Lets the open picker answer. */
        settlePick: undefined as (() => void) | undefined,
        /** Settles a held start, as the gateway would. */
        settleStart: undefined as ((outcome: Error) => void) | undefined,
        /** Whether the native header is drawn, for a test of the chat's title. */
        showsHeader: false,
        /** The `draftFrom` of each start the screen sent, in order. */
        startedDrafts: [] as (string | undefined)[],
        /** Whether a start answers as a resend of a saved send (`duplicate: true`). */
        startedDuplicate: false,
        /** The `fileIds` of each start the screen sent, in order. */
        startedFiles: [] as (string[] | undefined)[],
        /** The `clientMessageId` of each start the screen sent, in order. */
        startedIds: [] as string[],
        startedModels: [] as string[],
        /** The prompt of each start the screen sent, in order. */
        startedPrompts: [] as string[],
        /** The `threadId` each start named, in order: none for a new chat. */
        startedTargets: [] as (string | undefined)[],
        /** The thread every start answers with. */
        startedThreadId: "t1",
        /** What the live list of a chat's waiting sub-agent requests answers (`listSubAgentApprovals`). */
        subAgentRequests: [] as unknown[],
        /** What each `Text` rendered: a row skipped by its memo adds nothing. */
        textRenders: [] as string[],
        /** Whether an upload fails, as with no connection. */
        uploadFails: false,
        /** How many ids the screen has asked for: each is new. */
        uuids: 0,
    };
});

const stable = vi.hoisted(() => {
    const noop = () => {};

    return {
        client: {
            mutation: async (reference: { __lunoraRef: string }, args: unknown) => {
                // eslint-disable-next-line no-underscore-dangle -- the client's own name for the procedure's path
                harness.mutations.push([reference.__lunoraRef.split(":").at(-1) ?? "", args]);

                return { cancelled: true };
            },
            query: async (_query: unknown, args: { clientMessageId?: string; messageId?: string; paginationOpts?: { cursor: string | null }; streamId?: string }) => {
                if (args.streamId !== undefined) {
                    return harness.hostTurn;
                }

                // A coding agent's patch (`getAgentPatch`).
                if (args.messageId !== undefined) {
                    return { patch: "the patch" };
                }

                // The coding agent's session of the chat (`getHostSession`): none, unless a test gives it one.
                if (args.clientMessageId === undefined && args.paginationOpts === undefined) {
                    return harness.hostSession;
                }

                // The lookup of a send whose answer was lost.
                if (args.clientMessageId !== undefined) {
                    return args.clientMessageId === harness.savedStartFor ? harness.savedStart : { outcome: "none" };
                }

                harness.pageArgs = args;

                const cursor = args.paginationOpts?.cursor ?? null;

                if (cursor === null) {
                    harness.newestReads += 1;
                }

                if (cursor !== null) {
                    return await harness.olderPage(cursor);
                }

                await harness.newestPageGate?.();
                harness.newestPageServed = true;
                harness.onNewestServed?.();

                return {
                    continueCursor: "older",
                    isDone: !harness.hasOlder,
                    page: [
                        { _creationTime: 1, id: "q1", parts: [{ text: "Why?", type: "text" }], role: "user", status: "success" },
                        { _creationTime: 2, id: "a1", parts: [{ text: "An earlier answer", type: "text" }], role: "assistant", status: "success" },
                        ...harness.newerMessages,
                    ],
                };
            },
            setAuthToken: noop,
            // No browser and no reply runs in these chats, unless a test plays them (`live`), by the query's path. The sub-agent requests of a
            // chat answer `subAgentRequests`.
            subscribe: (query: { __lunoraRef: string }, args: { parentThreadId?: string }, onValue: (value: unknown) => void) => {
                if (args.parentThreadId !== undefined) {
                    onValue({ cut: [], requests: harness.subAgentRequests });
                }

                // eslint-disable-next-line no-underscore-dangle -- the client's own name for the query's path
                harness.live.push({ name: query.__lunoraRef, onValue });

                return noop;
            },
        },
        /** Stops a voice note that plays. */
        closeVoice: vi.fn<() => void>(),
        insets: { bottom: 0, left: 0, right: 0, top: 0 },
        offline: { cache: undefined, refreshTick: 0, reportRead: noop },
        router: { setParams: noop },
        session: { hasToken: true, status: "signed-in", user: { id: "u1" } },
        voice: { error: undefined, finish: async () => {}, phase: "idle", start: async () => {} },
        writeControl: { disabled: false, reason: undefined },
    };
});

// eslint-disable-next-line no-restricted-syntax -- the lock asks through a native module; nothing leaves the app here
vi.mock(import("@/app-lock/phone-lock"), () => ({ appLock: { handOff: async <T,>(work: () => Promise<T>) => await work() } } as never));

// The native primitives as plain DOM elements: `Text` records what it rendered.
// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node; the screen imports it directly
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: {
        addEventListener: () => {
            return { remove: () => {} };
        },
        announceForAccessibility: (message: string) => {
            harness.announcements.push(message);
        },
        isReduceMotionEnabled: async () => true,
    },
    // The app is in the front (`useIsAppActive`).
    AppState: {
        addEventListener: () => {
            return { remove: () => {} };
        },
        currentState: "active",
    },
    Image: () => null,
    Keyboard: {
        addListener: (event: string, listener: () => void) => {
            harness.keyboardListeners[event] = listener;

            return { remove: () => {} };
        },
    },
    KeyboardAvoidingView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    LayoutAnimation: { configureNext: () => {} },
    Modal: ({ children, visible }: { children: ReactNode; visible: boolean }) => {
        if (!visible) {
            return null;
        }

        return <div>{children}</div>;
    },
    Platform: { OS: "android", select: (options: { default?: string }) => options.default },
    Pressable: ({ accessibilityLabel, children, disabled, onPress }: { accessibilityLabel?: string; children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
    ),
    ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Share: { share: async () => {} },
    StyleSheet: { absoluteFill: {} },
    Text: ({ children }: { children: ReactNode }) => {
        harness.textRenders.push(String(children));

        return <span>{children}</span>;
    },
    // The list's room is the last view with a layout handler: it is the child of the screen's own.
    TextInput: Object.assign(
        ({ accessibilityLabel, onChangeText, value }: { accessibilityLabel: string; onChangeText: (text: string) => void; value: string }) => (
            <textarea aria-label={accessibilityLabel} onChange={(event) => onChangeText(event.target.value)} value={value} />
        ),
        {
            State: {
                currentlyFocusedInput: () => {
                    return {
                        blur: () => {
                            harness.blurs += 1;
                        },
                    };
                },
            },
        },
    ),
    useColorScheme: () => "light",
    useWindowDimensions: () => {
        return { fontScale: 1 };
    },
    View: ({ children, onLayout }: { children: ReactNode; onLayout?: (event: { nativeEvent: { layout: { height: number } } }) => void }) => {
        if (onLayout) {
            harness.list.layout = onLayout;
        }

        return <div>{children}</div>;
    },
} as never));

// The message box's keyboard wrapper, as the plain text box it wraps.
// eslint-disable-next-line no-restricted-syntax -- the keyboard wrapper is a native view that cannot load in Node
vi.mock(import("react-native-external-keyboard"), () => ({
    K: {
        Input: ({ accessibilityLabel, onChangeText, value }: { accessibilityLabel: string; onChangeText: (text: string) => void; value: string }) => (
                <textarea aria-label={accessibilityLabel} onChange={(event) => onChangeText(event.target.value)} value={value} />
        ),
    },
} as never));

// The list renders every row through the screen's own `renderItem`, as the real one does for the rows on screen.
// eslint-disable-next-line no-restricted-syntax -- the native list cannot load in Node
vi.mock(import("@legendapp/list/react-native"), () => ({
    LegendList: ({
        data,
        keyExtractor,
        ListFooterComponent,
        ListHeaderComponent,
        onContentSizeChange,
        onScroll,
        onUserScroll,
        ref,
        renderItem,
    }: {
        data: { id: string }[];
        keyExtractor: (item: unknown) => string;
        ListFooterComponent?: ReactNode;
        ListHeaderComponent?: ReactNode;
        onContentSizeChange: (width: number, height: number) => void;
        onScroll: (event: unknown) => void;
        onUserScroll?: () => void;
        ref?: Ref<unknown>;
        renderItem: (info: { item: unknown }) => ReactNode;
    }) => {
        harness.listRenders.push(1);
        harness.list.onContentSizeChange = onContentSizeChange;
        harness.list.onScroll = onScroll;
        harness.list.onUserScroll = onUserScroll;

        useImperativeHandle(ref, () => {
            const places = new Map(data.map(({ id }, index) => [id, index]));
            const topOf = (key: string) => (places.get(key) ?? NaN) * 100;

            return {
                anchorVisibleContent: ({ key }: { key: string }) => {
                    return { key, offset: harness.list.top - topOf(key) };
                },
                getState: () => {
                    return {
                        data,
                        indexByKey: (key: string) => places.get(key),
                        positionByKey: (key: string) => topOf(key),
                        scrollLength: 100,
                        sizeAtIndex: () => 100,
                    };
                },
                scrollToEnd: harness.list.scrollToEnd,
                scrollToKey: async (options: { key: string }) => {
                    harness.list.top = topOf(options.key);
                    await harness.list.scrollToKey(options);
                },
            };
        });

        return (
                <div>
                    {ListHeaderComponent}
                    {data.map((item) => createElement(Fragment, { key: keyExtractor(item) }, renderItem({ item })))}
                    {ListFooterComponent}
                </div>
        );
    },
} as never));

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator; the route is fixed here
vi.mock(import("expo-router"), async () => {
    const { useEffect } = await import("react");

    return {
        // The header's title is drawn by the native stack.
        Stack: {
            Screen: ({ options }: { options: { headerTitle?: () => ReactNode } }) => {
                if (!harness.showsHeader) {
                    return null;
                }

                return <header>{options.headerTitle?.()}</header>;
            },
        },
        useFocusEffect: (effect: () => (() => void) | undefined) => {
            useEffect(effect, [effect]);
        },
        // The chat is on screen, unless a test covers it: its reply checks run (`useReplyConfirmation`'s pause).
        useIsFocused: () => harness.isFocused,
        useLocalSearchParams: () => {
            return { threadId: harness.routeThreadId, ...harness.routeShare !== undefined && { share: harness.routeShare }, ...harness.routeUnsaved !== undefined && { unsaved: harness.routeUnsaved } };
        },
        useRouter: () => stable.router,
    } as never;
});

// eslint-disable-next-line no-restricted-syntax -- a native module; the player has its own test (`files/voice-note.test.tsx`)
vi.mock(import("@/chat/files/phone-voice-player"), () => ({ voicePlayer: { close: stable.closeVoice, isHeld: () => false, stateOf: () => undefined, subscribe: () => () => {} } } as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-crypto"), () => ({
    randomUUID: () => {
        harness.uuids += 1;

        return `client-message-id-${harness.uuids}`;
    },
} as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("react-native-safe-area-context"), () => ({ useSafeAreaInsets: () => stable.insets } as never));

// eslint-disable-next-line no-restricted-syntax -- the signed-in session comes from the app's provider, absent here
vi.mock(import("@/auth/auth-state"), () => ({ useAuth: () => stable.session } as never));

// eslint-disable-next-line no-restricted-syntax -- the token mint is a network call
vi.mock(import("@/auth/grant"), () => ({ fetchAccessToken: async () => "jwt" } as never));

// eslint-disable-next-line no-restricted-syntax -- secure storage is a native module
vi.mock(import("@/auth/secure-store"), () => ({ secureGrantStore: {} } as never));

// eslint-disable-next-line no-restricted-syntax -- files are fetched and handed over by native modules
vi.mock(import("@/chat/files/file-tools"), () => ({ chatPictures: {}, forgetChatFiles: () => {} } as never));

// eslint-disable-next-line no-restricted-syntax -- secure storage is a native module
vi.mock(import("@/chat/last-thread-store"), () => ({ forgetLastThread: async () => {}, rememberLastThread: async () => {} } as never));

// The start answers with a reply stream, or waits until the test settles it; everything else of the chat API is real.
// eslint-disable-next-line no-restricted-syntax -- the start is a network call
vi.mock(import("@/chat/chat-api"), async (importOriginal) => {
    const original = await importOriginal<typeof import("@/chat/chat-api")>();
    const started = { contentType: "text/event-stream", messageId: "m2", streamId: "s1", streaming: true, streamToken: "token", threadId: "t1" };

    return {
        ...original,
        startChat: async ({ body }: { body: { clientMessageId: string; draftFrom?: string; fileIds?: string[]; model: string; prompt: string; threadId?: string } }) => {
            harness.startedPrompts.push(body.prompt);
            harness.startedDrafts.push(body.draftFrom);
            harness.startedFiles.push(body.fileIds);
            harness.startedIds.push(body.clientMessageId);
            harness.startedModels.push(body.model);
            harness.startedTargets.push(body.threadId);

            if (!harness.holdStart) {
                return { ...started, ...harness.startedDuplicate && { duplicate: true }, threadId: harness.startedThreadId };
            }

            return await new Promise((_resolve, reject) => {
                harness.settleStart = reject;
            });
        },
    } as never;
});

// The stream hands its delta handler to the test, which plays the reply, and ends when the test says so.
// eslint-disable-next-line no-restricted-syntax -- the reply stream is a network call
vi.mock(import("@/chat/stream"), async (importOriginal) => ({
    ...await importOriginal<typeof import("@/chat/stream")>(),
    relayReply: async ({ onDelta }: { onDelta: (delta: { reasoning: string; text: string }) => void }) => {
        harness.onDelta = onDelta;

        return await new Promise((resolve) => {
            harness.finishReply = resolve;
        });
    },
} as never));

// eslint-disable-next-line no-restricted-syntax -- the build config is read from Expo's native constants
vi.mock(import("@/lib/config"), () => {
    const config = { appUrl: "https://app", gatewayUrl: "https://gateway", lunoraUrl: "https://lunora" };

    return { loadConfig: () => config } as never;
});

// eslint-disable-next-line no-restricted-syntax -- the client opens a socket on import
vi.mock(import("@/lib/lunora"), () => ({ getClient: () => stable.client } as never));

// eslint-disable-next-line no-restricted-syntax -- a native streaming fetch
vi.mock(import("@/lib/streaming-fetch"), () => ({ streamingFetch: async () => new Response() } as never));

// eslint-disable-next-line no-restricted-syntax -- notifications are a native module
vi.mock(import("@/notifications/use-phone-push"), () => ({ offerPhonePush: () => {} } as never));

// eslint-disable-next-line no-restricted-syntax -- the bytes go out through the native file system
vi.mock(import("@/chat/attachments/upload-attachments"), () => ({
    uploadAttachments: async (attachments: AttachmentList) =>
        await attachments.upload(async ({ name }) => {
            harness.duringUpload?.();

            if (harness.uploadFails) {
                throw new Error("offline");
            }

            return `id-${name}`;
        }, new AbortController()),
} as never));

// eslint-disable-next-line no-restricted-syntax -- native file system
vi.mock(import("@/share-in/kept-files"), () => ({ discardFile: () => {} } as never));

// eslint-disable-next-line no-restricted-syntax -- the camera and the pickers are native modules
vi.mock(import("@/chat/attachments/pick-files"), () => ({
    pickFiles: async () =>
        await new Promise((resolve) => {
            harness.settlePick = () => {
                resolve({ files: harness.pickedFiles, kind: "picked" });
            };
        }),
} as never));

// eslint-disable-next-line no-restricted-syntax -- native file system
vi.mock(import("@/share-in/keep-files"), () => {
    return {
        keepFiles: async (files: ReadonlyArray<{ name: string; type: string; uri: string }>) => {
            return {
                files: files.map((file) => {
                    return { ...file, size: 10 };
                }),
                unreadable: [],
            };
        },
    };
});

// eslint-disable-next-line no-restricted-syntax -- the banner reads the app's offline provider, absent here
vi.mock(import("@/offline/offline-banner"), () => ({ OfflineBanner: () => null } as never));

// eslint-disable-next-line no-restricted-syntax -- the offline state comes from the app's provider, absent here
vi.mock(import("@/offline/offline-context"), () => ({ useOffline: () => stable.offline, useWriteControl: () => stable.writeControl } as never));

// eslint-disable-next-line no-restricted-syntax -- the recorder and the speech recognizer are native modules
vi.mock(import("@/voice/use-dictation"), () => ({
    useDictation: ({ onText }: { onText: (text: string) => void }) => {
        harness.dictate = onText;

        return stable.voice;
    },
} as never));

// eslint-disable-next-line no-restricted-syntax -- see above
vi.mock(import("@/voice/voice-button"), () => ({ VoiceBar: () => null, VoiceButton: () => null } as never));

/** The chat under the app's return signal, at the number the signal has reached. */
const showChat = (root: Root | undefined, resume: number): void => {
    act(() => {
        root?.render(createElement(ResumeContext, { value: resume }, createElement(ChatScreen)));
    });
};

const rendered = (text: string): number => harness.textRenders.filter((entry) => entry === text).length;

describe("the chat screen streaming a reply", () => {
    const mounted: { container?: HTMLElement; root?: Root } = {};

    beforeEach(() => {
        harness.holdStart = false;
        harness.frames = [];
        harness.listRenders = [];
        harness.textRenders = [];
        harness.onDelta = undefined;
        harness.finishReply = undefined;
        vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
            harness.frames.push(callback);

            return harness.frames.length;
        });
        vi.stubGlobal("cancelAnimationFrame", () => {});
        // React reads this to allow `act` outside a testing library.
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
        vi.unstubAllGlobals();
    });

    it("renders once for a frame of chunks, and only the row the text lands in", async () => {
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await vi.waitFor(() => {
            expect(mounted.container?.textContent).toContain("An earlier answer");
        });

        const box = mounted.container?.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message']");

        act(() => {
            if (!box) {
                return;
            }

            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, "Go on");
            box.dispatchEvent(new Event("input", { bubbles: true }));
        });

        const send = [...mounted.container?.querySelectorAll("button") ?? []].find((button) => button.getAttribute("aria-label") === "Send");

        await act(async () => {
            send?.click();
            await vi.waitFor(() => {
                expect(harness.onDelta).toBeDefined();
            });
        });

        const listBefore = harness.listRenders.length;
        const questionBefore = rendered("Why?");
        const earlierBefore = rendered("An earlier answer");

        act(() => {
            for (const text of ["Be", "cause ", "it ", "is", "."]) {
                harness.onDelta?.({ reasoning: "", text });
            }
        });

        // Nothing is written until the frame.
        expect(harness.listRenders).toHaveLength(listBefore);

        act(() => {
            const due = [...harness.frames];

            harness.frames.length = 0;

            for (const frame of due) {
                frame();
            }
        });

        expect(mounted.container?.textContent).toContain("Because it is.");
        expect(harness.listRenders).toHaveLength(listBefore + 1);
        expect(rendered("Why?")).toBe(questionBefore);
        expect(rendered("An earlier answer")).toBe(earlierBefore);

        await act(async () => {
            harness.finishReply?.("finished");
            await Promise.resolve();
        });
    });

    it("keeps a running reply, the typed draft and the scroll when the app comes back to the front", async () => {
        const show = (resume: number) => showChat(mounted.root, resume);
        const setBox = (value: string) => {
            act(() => {
                const box = mounted.container?.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message']");

                if (!box) {
                    return;
                }

                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, value);
                box.dispatchEvent(new Event("input", { bubbles: true }));
            });
        };

        show(0);
        await vi.waitFor(() => {
            expect(mounted.container?.textContent).toContain("An earlier answer");
        });
        setBox("Go on");

        const send = [...mounted.container?.querySelectorAll("button") ?? []].find((button) => button.getAttribute("aria-label") === "Send");

        await act(async () => {
            send?.click();
            await vi.waitFor(() => {
                expect(harness.onDelta).toBeDefined();
            });
        });
        act(() => {
            harness.onDelta?.({ reasoning: "", text: "Because it is." });
        });
        act(() => {
            const due = [...harness.frames];

            harness.frames.length = 0;

            for (const frame of due) {
                frame();
            }
        });
        setBox("Next thought");

        const reads = harness.newestReads;
        const scrolls = harness.list.scrollToEnd.mock.calls.length;

        show(1);
        await act(async () => {
            await Promise.resolve();
        });

        const box = mounted.container?.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message']");

        expect(mounted.container?.textContent?.split("Because it is.").length).toBe(2);
        expect(box?.value).toBe("Next thought");
        expect(harness.newestReads).toBe(reads);
        expect(harness.list.scrollToEnd.mock.calls).toHaveLength(scrolls);

        await act(async () => {
            harness.finishReply?.("finished");
            await Promise.resolve();
        });
    });
});

describe("the chat screen's composer", () => {
    const mounted: { container?: HTMLElement; root?: Root } = {};

    const messageBox = (): HTMLTextAreaElement => {
        const box = mounted.container?.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message']");

        if (!box) {
            throw new Error("The message box is not on screen.");
        }

        return box;
    };

    const typeInto = (value: string) => {
        act(() => {
            const box = messageBox();

            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, value);
            box.dispatchEvent(new Event("input", { bubbles: true }));
        });
    };

    const openChat = async () => {
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await vi.waitFor(() => {
            expect(mounted.container?.textContent).toContain("An earlier answer");
        });
    };

    beforeEach(() => {
        harness.listRenders = [];
        harness.textRenders = [];
        harness.settleStart = undefined;
        harness.holdStart = true;
        harness.startedIds = [];
        harness.startedModels = [];
        harness.startedDrafts = [];
        harness.startedFiles = [];
        harness.startedPrompts = [];
        harness.uploadFails = false;
        harness.duringUpload = undefined;
        harness.routeShare = undefined;
        harness.announcements = [];
        harness.savedStart = { outcome: "none" };
        harness.startedTargets = [];
        harness.startedThreadId = "t1";
        harness.startedDuplicate = false;
        harness.uuids = 0;
        harness.routeThreadId = "t1";
        harness.routeUnsaved = undefined;
        returnedPrompts.clear();
        // React reads this to allow `act` outside a testing library.
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
        // Shared fixtures go back whether the test passed or not, so one failure does not leak into the next.
        harness.isFocused = true;
        harness.newestPageGate = undefined;
        harness.newestPageServed = false;
        harness.onNewestServed = undefined;
        harness.savedStart = { outcome: "none" };
        harness.savedStartFor = undefined;
        stable.offline.cache = undefined;
        stable.offline.refreshTick = 0;
        stable.router.setParams = () => {};
        harness.subAgentRequests = [];
        // What a test recorded as refused (a deleted chat stays refused) must not reach the next test.
        returnedPrompts.clear();
    });

    it("shows a waiting sub-agent's question in the chat it was delegated from", async () => {
        harness.subAgentRequests = [
            {
                approvalId: "approval-1",
                childThreadId: "child-1",
                othersOpen: 0,
                question: { choices: ["Red", "Blue"], question: "Which colour?" },
                runId: "run-1",
                skillSlug: null,
            },
        ];

        await openChat();

        await vi.waitFor(() => {
            expect(mounted.container?.textContent).toContain("Which colour?");
        });
        expect(mounted.container?.textContent).toContain(subAgentQuestionText().subAgent);
    });

    it("shows no question card in a chat whose sub-agents wait on nothing", async () => {
        await openChat();

        expect(mounted.container?.textContent).not.toContain(subAgentQuestionText().waiting);
    });

    describe("the files a turn on the person's computer changed", () => {
        const withChanges = (userId: string) => {
            harness.newerMessages = [
                {
                    _creationTime: 3,
                    hostChanges: { files: [{ added: 1, path: "src/a.ts", removed: 0 }], patchRowId: "r1" },
                    id: "a2",
                    parts: [{ text: "Fixed it.", type: "text" }],
                    role: "assistant",
                    status: "success",
                    userId,
                },
            ];
        };
        const openFile = () => [...mounted.container?.querySelectorAll("button") ?? []].find((button) => button.getAttribute("aria-label")?.startsWith("src/a.ts"));

        afterEach(() => {
            harness.newerMessages = [];
            agentPatches.clear();
            Reflect.deleteProperty(stable.router, "push");
        });

        it("open their diff, which goes with the chat when it is left", async () => {
            const push = vi.fn<(route: string) => void>();

            Object.assign(stable.router, { push });
            withChanges("u1");
            await openChat();
            act(() => openFile()?.click());

            // The patches stay on the server until one is asked for.
            expect(harness.pageArgs).toMatchObject({ withoutPatches: true });
            // Neither the chat nor the file is in the route.
            expect(push).toHaveBeenCalledExactlyOnceWith("/agent-changes");
            expect(agentPatches.get().opened).toMatchObject({ path: "src/a.ts", threadId: "t1" });

            await agentPatches.load("t1", "r1");

            expect(agentPatches.get().patches.size).toBe(1);

            act(() => mounted.root?.render(null));

            expect(agentPatches.get()).toStrictEqual({ opened: undefined, patches: new Map() });
        });

        it("go with the chat when the server refuses it", async () => {
            withChanges("u1");
            await openChat();
            await agentPatches.load("t1", "r1");
            act(() => returnedPrompts.forget("t1"));

            expect(openFile()).toBeUndefined();
            expect(agentPatches.get().patches.size).toBe(0);
        });

        it("are not shown to a person the chat is shared with", async () => {
            withChanges("the-owner");
            await openChat();

            expect(mounted.container?.textContent).toContain("Fixed it.");
            expect(mounted.container?.textContent).not.toContain("src/a.ts");
        });
    });

    it("types into the real composer without rendering the screen or its message list again", async () => {
        await openChat();

        const listBefore = harness.listRenders.length;

        for (const text of ["H", "He", "Hel", "Hell", "Hello"]) {
            typeInto(text);
        }

        expect(messageBox().value).toBe("Hello");
        expect(harness.listRenders).toHaveLength(listBefore);
    });

    const buttonNamed = (name: string): HTMLButtonElement | undefined => [...mounted.container?.querySelectorAll("button") ?? []].find((button) => button.textContent === name || button.getAttribute("aria-label") === name);

    /** Sends `text` from the box, and refuses its start: the prompt is kept in the chat's list, not put back in the box. */
    const sendAndRefuse = async (text: string) => {
        const { ChatError } = await import("@/chat/chat-api");

        typeInto(text);

        await act(async () => {
            harness.settleStart = undefined;
            buttonNamed("Send")?.click();
            await vi.waitFor(() => {
                expect(harness.settleStart).toBeDefined();
            });
        });

        await act(async () => {
            harness.settleStart?.(new ChatError("The message was refused.", { isRefusal: true }));
            await vi.waitFor(() => {
                expect(buttonNamed("Resend")).toBeDefined();
            });
        });
    };

    it("sends the typed prompt, empties the box, and keeps the prompt as an item when the start is refused", async () => {
        await openChat();
        await sendAndRefuse("Go on");

        expect(messageBox().value).toBe("");
        expect(mounted.container?.textContent).toContain("The message was refused.");
        expect(returnedPrompts.list("t1").map((item) => item.prompt)).toStrictEqual(["Go on"]);
    });

    it("says why a send failed once, on its item, not again in a notice that outlives a discard", async () => {
        await openChat();
        await sendAndRefuse("Go on");

        expect(mounted.container?.textContent?.split("The message was refused.")).toHaveLength(2);

        act(() => {
            buttonNamed("Discard")?.click();
        });

        expect(mounted.container?.textContent).not.toContain("The message was refused.");
    });

    it("opens a new chat with a share's text and sends nothing until Send is pressed, marked, on a resend too", async () => {
        incomingShares.receive("u1")({ files: [], text: "https://example.com/article" });
        harness.routeShare = incomingShares.open("u1").at(0);
        harness.routeThreadId = "new";
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });

        expect(messageBox().value).toBe("https://example.com/article");
        expect(harness.startedIds).toStrictEqual([]);

        await sendAndRefuse("Read https://example.com/article");
        await act(async () => {
            buttonNamed("Resend")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(2);
            });
        });

        // The server binds the id to the mark, so a resend without it would be refused.
        expect(harness.startedDrafts).toStrictEqual(["shellLink", "shellLink"]);
        expect(harness.startedIds[1]).toBe(harness.startedIds[0]);
    });

    it("sends a share's file with no text once it has uploaded, and the same file on a resend", async () => {
        incomingShares.receive("u1")({ files: [{ name: "a.pdf", size: 10, type: "application/pdf", uri: "file:///a" }], text: "" });
        harness.routeShare = incomingShares.open("u1").at(0);
        harness.routeThreadId = "new";
        harness.uploadFails = true;
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });

        expect(mounted.container?.textContent).toContain("a.pdf");

        await act(async () => {
            buttonNamed("Send")?.click();
        });

        // The file did not upload: nothing is sent, and it stays to try again.
        expect(harness.startedIds).toStrictEqual([]);
        expect(mounted.container?.textContent).toContain("Did not upload");

        harness.uploadFails = false;
        await sendAndRefuse("");
        await act(async () => {
            buttonNamed("Resend")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(2);
            });
        });

        expect(harness.startedFiles).toStrictEqual([["id-a.pdf"], ["id-a.pdf"]]);
        expect(harness.startedIds[1]).toBe(harness.startedIds[0]);
        // No words were shared, so none are marked as such.
        expect(harness.startedDrafts).toStrictEqual([undefined, undefined]);
    });

    it("sends the text that stood there when Send was pressed, and leaves words dictated during the upload in the box", async () => {
        incomingShares.receive("u1")({ files: [{ name: "a.pdf", size: 10, type: "application/pdf", uri: "file:///a" }], text: "Summarise this" });
        harness.routeShare = incomingShares.open("u1").at(0);
        harness.routeThreadId = "new";
        harness.duringUpload = () => harness.dictate?.("not read by anyone");
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });

        await act(async () => {
            buttonNamed("Send")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(1);
            });
        });

        expect(harness.startedPrompts).toStrictEqual(["Summarise this"]);
        expect(harness.startedDrafts).toStrictEqual(["shellLink"]);
        expect(messageBox().value).toBe("not read by anyone");
    });

    it("sends a photo picked in an existing chat, and holds Send until it is in the message", async () => {
        harness.pickedFiles = [{ name: "cat.jpg", type: "image/jpeg", uri: "file:///cat" }];
        await openChat();

        // Which runner the chat has is not known yet: one on a computer takes no files.
        expect(buttonNamed("+")?.disabled).toBe(true);

        act(() => {
            harness.live.findLast(({ name }) => name.includes("getHostSession"))?.onValue(null);
        });
        act(() => {
            buttonNamed("+")?.click();
        });
        act(() => {
            buttonNamed("Photos")?.click();
        });
        typeInto("What is this?");

        expect(buttonNamed("Take photo")).toBeUndefined();
        expect(buttonNamed("Send")?.disabled).toBe(true);
        expect(mounted.container?.textContent).toContain("Adding files…");

        await act(async () => {
            harness.settlePick?.();
            await vi.waitFor(() => {
                expect(mounted.container?.textContent).toContain("cat.jpg");
            });
        });
        await act(async () => {
            buttonNamed("Send")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(1);
            });
        });

        expect(harness.startedFiles).toStrictEqual([["id-cat.jpg"]]);
        expect(harness.startedPrompts).toStrictEqual(["What is this?"]);
        expect(harness.startedTargets).toStrictEqual(["t1"]);
    });

    it("puts no share into an existing chat's message box", async () => {
        incomingShares.receive("u1")({ files: [], text: "Not for this chat" });
        harness.routeShare = incomingShares.open("u1").at(0);
        await openChat();

        expect(messageBox().value).toBe("");
    });

    it("turns off Discard and Resend of an item a resend is still settling, whichever screen began it", async () => {
        await openChat();
        await sendAndRefuse("Go on");

        const item = returnedPrompts.list("t1")[0] as { id: string };

        act(() => {
            returnedPrompts.beginResend(item.id, { clientMessageId: "a", model: "m" });
        });

        expect(buttonNamed("Discard")?.disabled).toBe(true);
        expect(buttonNamed("Resend")?.disabled).toBe(true);

        act(() => {
            returnedPrompts.endSend(item.id);
        });

        expect(buttonNamed("Discard")?.disabled).toBe(false);
        expect(buttonNamed("Resend")?.disabled).toBe(false);
    });

    it("resends a refused prompt that moved to the thread another send made under its own id, to the chat it now sits in", async () => {
        harness.routeThreadId = "new";
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await sendAndRefuse("First try");
        typeInto("Second try");
        harness.holdStart = false;

        await act(async () => {
            buttonNamed("Send")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(2);
            });
        });
        await vi.waitFor(() => {
            expect(buttonNamed("Resend")).toBeDefined();
        });

        // The second send's reply ends, so sending is open again.
        await act(async () => {
            harness.finishReply?.("finished");
        });

        await act(async () => {
            buttonNamed("Resend")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(3);
            });
        });

        expect(harness.startedIds[2]).toBe(harness.startedIds[0]);
        expect(harness.startedTargets[0]).toBeUndefined();
        // It was refused, so it never reached the server: it goes to the chat it moved into.
        expect(harness.startedTargets[2]).toBe("t1");
        await vi.waitFor(() => {
            expect(returnedPrompts.list("t1")).toStrictEqual([]);
        });
    });

    it("leaves the composer's draft and chat as they were when a resend of another chat's item is answered elsewhere", async () => {
        await openChat();
        typeInto("Mine, not sent yet");
        act(() => {
            giveBack(returnedPrompts, "t1", { clientMessageId: "first-id", prompt: "From elsewhere" });
        });
        harness.startedThreadId = "t9";
        harness.startedDuplicate = true;
        harness.holdStart = false;
        stable.router.setParams = vi.fn();

        await act(async () => {
            buttonNamed("Resend")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(1);
            });
        });
        await vi.waitFor(() => {
            expect(returnedPrompts.list("t1")).toStrictEqual([]);
        });

        // The draft is still the composer's, the chat on screen is still t1's, and no route moved.
        expect(messageBox().value).toBe("Mine, not sent yet");
        // The resent prompt is not left in this chat's transcript.
        expect(mounted.container?.textContent).not.toContain("From elsewhere");
        expect(mounted.container?.textContent).toContain("An earlier answer");
        expect(stable.router.setParams).not.toHaveBeenCalled();
        expect(mounted.container?.textContent).toContain("sent to the chat it first reached");
    });

    it("resends a message an earlier run of the app left as its first send was, and drops it when the server says it has it", async () => {
        await openChat();
        act(() => {
            returnedPrompts.restore([
                {
                    chat: "t1",
                    createdAt: 1,
                    item: { clientMessageId: "first-id", id: "left-1", mayHaveBeenSent: true, model: "an-earlier-default", prompt: "Left behind", reason: "The app was closed.", threadId: "t1" },
                },
            ]);
        });

        // It is shown, and nothing went out by itself.
        expect(mounted.container?.textContent).toContain("Left behind");
        expect(harness.startedIds).toStrictEqual([]);

        harness.startedDuplicate = true;
        harness.holdStart = false;
        await act(async () => {
            buttonNamed("Resend")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toStrictEqual(["first-id"]);
            });
        });
        await vi.waitFor(() => {
            expect(returnedPrompts.entries()).toStrictEqual([]);
        });

        expect(harness.startedModels).toStrictEqual(["an-earlier-default"]);
        expect(harness.startedTargets).toStrictEqual(["t1"]);
    });

    it("keeps a new chat's message that lost its files as an item, so leaving the chat loses nothing, and sends its text under an id of its own", async () => {
        const chat = "new:earlier-1";

        giveBack(returnedPrompts, chat, { clientMessageId: "with-files", draftFrom: "shellLink", files: [{ id: "f1", name: "plan.pdf" }], prompt: "Read this" });
        harness.routeThreadId = "new";
        harness.routeUnsaved = chat;
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        typeInto("Typed since");
        act(() => {
            buttonNamed("Remove files")?.click();
        });

        // The box of a chat opened from the list is not kept: the text stays where it is.
        expect(messageBox().value).toBe("Typed since");
        act(() => {
            mounted.root?.unmount();
        });
        expect(returnedPrompts.list(chat)).toMatchObject([{ clientMessageId: null, prompt: "Read this" }]);

        mounted.root = createRoot(mounted.container as HTMLElement);
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await act(async () => {
            buttonNamed("Resend")?.click();
            await vi.waitFor(() => {
                expect(harness.startedDrafts).toStrictEqual(["shellLink"]);
            });
        });

        expect(harness.startedFiles).toStrictEqual([undefined]);
        expect(harness.startedIds).toStrictEqual(["client-message-id-1"]);
    });

    it("keeps the id a resend goes out under when the item had none, so an app that is killed meanwhile resends that one", async () => {
        await openChat();
        act(() => {
            giveBack(returnedPrompts, "t1", { clientMessageId: null, prompt: "Its id was another request's", threadId: "t1" });
        });
        await act(async () => {
            buttonNamed("Resend")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(1);
            });
        });

        expect(returnedPrompts.entries()).toMatchObject([{ item: { clientMessageId: harness.startedIds[0], model: harness.startedModels[0] }, state: "resending" }]);
    });

    it("lets the files go of a message that may have been sent, once the server says it has neither them nor the message", async () => {
        const { ChatError } = await import("@/chat/chat-api");

        await openChat();
        act(() => {
            giveBack(returnedPrompts, "t1", { clientMessageId: "a", files: [{ id: "f1", name: "plan.pdf" }], mayHaveBeenSent: true, prompt: "Read this", threadId: "t1" });
        });
        expect(buttonNamed("Remove files")).toBeUndefined();

        await act(async () => {
            buttonNamed("Resend")?.click();
            await vi.waitFor(() => {
                expect(harness.settleStart).toBeDefined();
            });
        });
        await act(async () => {
            harness.settleStart?.(new ChatError("File not found", { isRefusal: true, status: 404 }));
            await vi.waitFor(() => {
                expect(buttonNamed("Remove files")).toBeDefined();
            });
        });

        expect(mounted.container?.textContent).toContain("Its files are no longer on the server.");
        expect(mounted.container?.textContent).not.toContain("may have been sent");
    });

    it("says a resend that made a new chat made one, not that it went back to a chat it reached", async () => {
        await openChat();
        act(() => {
            giveBack(returnedPrompts, "t1", { clientMessageId: "never-saved", prompt: "Never saved" });
        });
        harness.startedThreadId = "t9";
        harness.holdStart = false;

        await act(async () => {
            buttonNamed("Resend")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(1);
            });
        });
        await vi.waitFor(() => {
            expect(returnedPrompts.list("t1")).toStrictEqual([]);
        });

        expect(mounted.container?.textContent).toContain("sent as a new chat");
        expect(mounted.container?.textContent).not.toContain("first reached");
        stable.router.setParams = () => {};
    });

    it("finds the chat of a prompt whose answer was lost, and drops the item without resending when that chat was locked since", async () => {
        const forgotten: string[][] = [];

        stable.offline.cache = {
            forgetThreads: async (ids: string[]) => {
                forgotten.push(ids);
            },
            saveMessages: async () => {},
        } as never;
        harness.routeThreadId = "new";
        harness.savedStart = { outcome: "locked", threadId: "t7" };
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await sendAndRefuse("Lost answer");

        // The lookup answers "locked" for the id of the original send, whatever ids the setup allocated.
        harness.savedStartFor = harness.startedIds.at(0);
        harness.startedIds.length = 0;
        harness.holdStart = false;

        await act(async () => {
            buttonNamed("Resend")?.click();
        });
        await vi.waitFor(() => {
            expect(buttonNamed("Resend")).toBeUndefined();
        });

        expect(harness.startedIds).toHaveLength(0);
        expect(returnedPrompts.isRefused("t7")).toBe(true);
        // The refused chat's saved history is dropped too, so it does not reopen offline.
        expect(forgotten).toContainEqual(["t7"]);
        stable.offline.cache = undefined;
    });

    it("starts no second resend from the composer while the item is being resent elsewhere", async () => {
        await openChat();
        await sendAndRefuse("Go on");

        const item = returnedPrompts.list("t1")[0] as { id: string };

        act(() => {
            returnedPrompts.beginResend(item.id, { clientMessageId: "a", model: "m" });
        });
        typeInto("Go on");
        harness.holdStart = false;

        await act(async () => {
            buttonNamed("Send")?.click();
        });

        expect(harness.startedIds).toHaveLength(1);
        expect(messageBox().value).toBe("Go on");
    });

    it("ignores an unsaved param that is not an unsaved chat's key, so a crafted link borrows no chat's prompts", async () => {
        giveBack(returnedPrompts, "t1", { clientMessageId: "a", prompt: "Not for a stranger" });
        harness.routeThreadId = "new";
        harness.routeUnsaved = "t1";
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });

        expect(mounted.container?.textContent).not.toContain("Not for a stranger");
    });

    it("issues no queue for an unsaved key the app never issued, whatever a link says", async () => {
        harness.routeThreadId = "new";
        harness.routeUnsaved = "new:99";
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await sendAndRefuse("Under a made-up key");

        expect(returnedPrompts.list("new:99")).toStrictEqual([]);
        expect(returnedPrompts.unsavedChats()).toHaveLength(1);
        expect(returnedPrompts.unsavedChats()[0]?.key).not.toBe("new:99");
    });

    it("sends nothing, and says where the message is, when the chat it was saved into is in the trash: nothing of that chat stays here", async () => {
        harness.routeThreadId = "new";
        harness.savedStart = { outcome: "trashed", threadId: "t8" };
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await sendAndRefuse("Trashed chat prompt");

        harness.savedStartFor = harness.startedIds.at(0);
        harness.startedIds.length = 0;

        await act(async () => {
            buttonNamed("Resend")?.click();
        });
        await vi.waitFor(() => {
            expect(mounted.container?.textContent).toContain("Its chat is in the trash: restore the chat to see it.");
        });

        expect(harness.startedIds).toHaveLength(0);
        expect(mounted.container?.textContent).not.toContain("Trashed chat prompt");
        expect(returnedPrompts.entries()).toStrictEqual([]);

        // Restored, it is a chat like any other: a read of it opens it again.
        returnedPrompts.allow("t8", Date.now() + 1);
        expect(returnedPrompts.isRefused("t8")).toBe(false);
    });

    it("lists a new chat left with a failed prompt, and reopens it with that prompt", async () => {
        harness.routeThreadId = "new";
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await sendAndRefuse("Left behind");

        // Leave the chat: the list now offers it, under its own key.
        act(() => {
            mounted.root?.unmount();
        });

        const [entry] = returnedPrompts.unsavedChats();

        expect(entry?.preview).toBe("Left behind");

        // Opening that entry (the list passes its key) shows the prompt again, in its own chat.
        harness.routeUnsaved = entry?.key;
        mounted.root = createRoot(mounted.container as HTMLElement);
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });

        expect(mounted.container?.textContent).toContain("Left behind");
        expect(buttonNamed("Resend")).toBeDefined();
    });

    it("keeps two unsaved chats' returned prompts apart: each shows only its own", async () => {
        harness.routeThreadId = "new";
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await sendAndRefuse("First chat's prompt");

        // Leave that new chat and open another one.
        act(() => {
            mounted.root?.unmount();
        });
        mounted.root = createRoot(mounted.container as HTMLElement);
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });

        expect(mounted.container?.textContent).not.toContain("First chat's prompt");

        await sendAndRefuse("Second chat's prompt");

        expect(mounted.container?.textContent).toContain("Second chat's prompt");
        expect(mounted.container?.textContent).not.toContain("First chat's prompt");
    });

    it("sends retyped text of a failed new-chat prompt under that prompt's id, so the server makes one chat", async () => {
        harness.routeThreadId = "new";
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await sendAndRefuse("Go on");
        typeInto("Go on");

        await act(async () => {
            harness.settleStart = undefined;
            buttonNamed("Send")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(2);
            });
        });

        expect(harness.startedIds[1]).toBe(harness.startedIds[0]);
        // Still the new chat's own send: it names no thread, as the first try did.
        expect(harness.startedTargets[1]).toBeUndefined();
    });

    it("sends retyped text of a prompt that moved into this chat under its id and its own target", async () => {
        await openChat();
        // A prompt a new chat's failed send left, moved here when that chat's first message opened this thread.
        act(() => {
            giveBack(returnedPrompts, "t1", { clientMessageId: "moved-id", mayHaveBeenSent: true, prompt: "Moved prompt" });
        });
        typeInto("Moved prompt");
        harness.holdStart = false;

        await act(async () => {
            buttonNamed("Send")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(1);
            });
        });

        expect(harness.startedIds[0]).toBe("moved-id");
        // Its first request named no thread, and the retry names the same: the server binds the id to that request.
        expect(harness.startedTargets[0]).toBeUndefined();
    });

    it("does not reuse another new chat's id for the same text", async () => {
        harness.routeThreadId = "new";
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await sendAndRefuse("Go on");

        // A different new chat, opened fresh, types the same words.
        act(() => {
            mounted.root?.unmount();
        });
        mounted.root = createRoot(mounted.container as HTMLElement);
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        typeInto("Go on");

        await act(async () => {
            harness.settleStart = undefined;
            buttonNamed("Send")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(2);
            });
        });

        expect(harness.startedIds[1]).not.toBe(harness.startedIds[0]);
    });

    it("gives no prompt back from a send that fails after another screen of the same chat saw it refused", async () => {
        const { ChatError } = await import("@/chat/chat-api");

        await openChat();
        typeInto("Go on");

        await act(async () => {
            buttonNamed("Send")?.click();
            await vi.waitFor(() => {
                expect(harness.settleStart).toBeDefined();
            });
        });

        // Another screen of the chat reads it refused: this screen's own refusal flag is untouched.
        act(() => {
            returnedPrompts.forget("t1");
        });

        await act(async () => {
            harness.settleStart?.(new ChatError("The message was refused.", { isRefusal: true }));
        });

        // The send has settled once the composer is out of its working state; recovery ran before that.
        await vi.waitFor(() => {
            expect(mounted.container?.textContent).not.toContain("Working");
        });

        expect(returnedPrompts.list("t1")).toStrictEqual([]);
        expect(buttonNamed("Resend")).toBeUndefined();
    });

    it("drops, not gives back, a new chat's resend the server refuses for the chat its first try saved into", async () => {
        const { ChatError } = await import("@/chat/chat-api");

        harness.routeThreadId = "new";
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await sendAndRefuse("First try");

        await act(async () => {
            harness.settleStart = undefined;
            buttonNamed("Resend")?.click();
            await vi.waitFor(() => {
                expect(harness.settleStart).toBeDefined();
            });
        });
        await act(async () => {
            harness.settleStart?.(new ChatError("This chat is locked.", { code: "thread_locked", isRefusal: true, status: 403 }));
            await vi.waitFor(() => {
                expect(returnedPrompts.list("new")).toStrictEqual([]);
            });
        });

        expect(buttonNamed("Resend")).toBeUndefined();
        expect(mounted.container?.textContent).toContain("no longer available");
    });

    it("does not write a chat's history back when a read that began before another screen's refusal lands after it", async () => {
        const saved: string[] = [];
        let release: (() => void) | undefined;

        stable.offline.cache = {
            forgetThreads: async () => {},
            loadMessages: async () => [],
            saveMessages: async (id: string) => {
                saved.push(id);
            },
        } as never;
        harness.newestPageGate = async () => {
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
            await new Promise<void>((resolve) => {
                release = resolve;
            });
        };

        const served = new Promise<void>((resolve) => {
            harness.onNewestServed = resolve;
        });

        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await vi.waitFor(() => {
            expect(release).toBeDefined();
        });

        // Another screen refuses the chat while this read is out; the read then lands.
        act(() => {
            returnedPrompts.forget("t1");
        });
        // The read lands when its page is handed back; the awaited acts then flush what the screen does with it.
        await act(async () => {
            release?.();
            await served;
        });
        await act(async () => {});

        expect(saved).toStrictEqual([]);
        expect(mounted.container?.textContent).not.toContain("An earlier answer");
    });

    it("clears the chat on screen, and sets it refused, when another screen refuses it, however many times", async () => {
        await openChat();

        act(() => {
            returnedPrompts.forget("t1");
        });

        // The rows are gone and the screen says why.
        expect(mounted.container?.textContent).not.toContain("An earlier answer");
        expect(mounted.container?.textContent).toContain("no longer available");

        // The chat is read again and shows its history (it was unlocked meanwhile).
        stable.offline.refreshTick = 1;
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await vi.waitFor(() => {
            expect(mounted.container?.textContent).toContain("An earlier answer");
        });

        // A second lock of the same chat clears it again.
        act(() => {
            returnedPrompts.forget("t1");
        });

        expect(mounted.container?.textContent).not.toContain("An earlier answer");
        stable.offline.refreshTick = 0;
    });

    describe("when the app comes back to the front", () => {
        const show = (resume: number) => showChat(mounted.root, resume);

        it("reads the newest messages once more, and keeps the ones on screen meanwhile", async () => {
            show(0);
            await vi.waitFor(() => {
                expect(mounted.container?.textContent).toContain("An earlier answer");
            });

            const before = harness.newestReads;
            const gate = Promise.withResolvers<void>();

            harness.newestPageGate = async () => await gate.promise;
            show(1);
            await vi.waitFor(() => {
                expect(harness.newestReads).toBe(before + 1);
            });

            expect(mounted.container?.textContent).toContain("An earlier answer");

            gate.resolve();
            harness.newestPageGate = undefined;
            show(1);
            await act(async () => {
                await Promise.resolve();
            });

            expect(harness.newestReads).toBe(before + 1);
        });

        it("reads nothing while the chat is covered, and once when it is shown again", async () => {
            show(0);
            await vi.waitFor(() => {
                expect(mounted.container?.textContent).toContain("An earlier answer");
            });

            const before = harness.newestReads;

            harness.isFocused = false;
            show(1);
            show(2);
            await act(async () => {
                await Promise.resolve();
            });

            expect(harness.newestReads).toBe(before);

            harness.isFocused = true;
            show(2);
            await vi.waitFor(() => {
                expect(harness.newestReads).toBe(before + 1);
            });
        });
    });

    it("shows none of a chat's cached messages when it is already refused as the screen opens", async () => {
        const cached = { createdAt: 1, id: "c1", role: "user", shareText: "", status: "success", syncedAt: 1, text: "Cached secret", threadId: "t1", updatedAt: 1 };
        let isCacheRead = false;
        let releaseCache: (() => void) | undefined;

        stable.offline.cache = {
            forgetThreads: async () => {},
            loadMessages: async () => {
                isCacheRead = true;
                // The saved copy is handed back only when the test says so.
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
                await new Promise<void>((resolve) => {
                    releaseCache = resolve;
                });

                return [cached];
            },
            saveMessages: async () => {},
        } as never;
        // The live read stays out, so only the cached copy could be shown.
        harness.newestPageGate = async () => {
            await new Promise(() => {});
        };
        returnedPrompts.forget("t1");

        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await vi.waitFor(() => {
            expect(isCacheRead).toBe(true);
        });
        await act(async () => {
            releaseCache?.();

            for (let turn = 0; turn < 5; turn += 1) {
                // eslint-disable-next-line no-await-in-loop -- each turn lets the next microtask of the cache read run
                await Promise.resolve();
            }
        });

        expect(mounted.container?.textContent).not.toContain("Cached secret");
    });

    it("shows the text a read ahead saved on its first paint, while the server has not answered", async () => {
        const database = createTestDatabase();
        const cache = createOfflineCache(database);

        await cache.bindOwner("u1");

        const scoped = cache.forOwner("u1");
        const thread = { id: "t1", lastReplyAt: 500, lastViewedAt: 100, status: "finish", syncedAt: 1000, title: "Chat", updatedAt: 500 };

        await scoped.saveThreads([thread], { syncedAt: 1000 });
        await createReadAhead({
            cache: scoped,
            canRead: () => true,
            fetchRows: async (threadId, startedAt) => {
                return {
                    olderCursor: null,
                    rows: [toRow({ _creationTime: 5, id: "m9", parts: [{ text: "Finished on the web", type: "text" }], role: "assistant", status: "success" }, threadId, startedAt, "u1")],
                };
            },
        }).afterListRead([thread], 1000);

        stable.offline.cache = scoped as never;
        // The live read stays out: whatever is shown comes from the saved copy.
        harness.newestPageGate = async () => {
            await new Promise(() => {});
        };
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await vi.waitFor(() => {
            expect(mounted.container?.textContent).toContain("Finished on the web");
        });

        expect(harness.newestPageServed).toBe(false);
        database.close();
    });

    it("never shows or saves a deleted chat's message page, though the server still answers the read", async () => {
        const saved: string[] = [];

        stable.offline.cache = {
            forgetThreads: async () => {},
            loadMessages: async () => [],
            saveMessages: async (id: string) => {
                saved.push(id);
            },
        } as never;
        // The thread list has seen the chat's delete start; the server still serves its messages until the purge ends.
        returnedPrompts.forget("t1", undefined, { isGone: true });
        harness.newestPageServed = false;

        const served = new Promise<void>((resolve) => {
            harness.onNewestServed = resolve;
        });

        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await act(async () => {
            await served;
        });
        await act(async () => {});

        expect(mounted.container?.textContent).not.toContain("An earlier answer");
        expect(returnedPrompts.isRefused("t1")).toBe(true);
        // Its history does not go back to the disk.
        expect(saved).toStrictEqual([]);
    });

    it("publishes a refusal read from the server before the chat's saved copy is dropped, so a read landing between the two writes nothing", async () => {
        let releaseForget: (() => void) | undefined;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
        const forgetting = new Promise<void>((resolve) => {
            releaseForget = resolve;
        });
        const forgetStarted = new Promise<void>((resolve) => {
            stable.offline.cache = {
                forgetThreads: async () => {
                    resolve();
                    await forgetting;
                },
                loadMessages: async () => [],
                saveMessages: async () => {},
            } as never;
        });

        // The newest page the server refuses.
        harness.newestPageGate = async () => {
            throw Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" });
        };

        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await act(async () => {
            await forgetStarted;
        });

        // The saved copy is still being dropped; the refusal is already public, so a read that lands now is refused.
        expect(returnedPrompts.isRefused("t1")).toBe(true);

        await act(async () => {
            releaseForget?.();
        });
    });

    it("forgets a chat's prompts once, when its refusal is published, so a late repeat does not drop a prompt queued after it reopened", async () => {
        let releaseForget: (() => void) | undefined;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
        const forgetting = new Promise<void>((resolve) => {
            releaseForget = resolve;
        });
        const forgetStarted = new Promise<void>((resolve) => {
            stable.offline.cache = {
                forgetThreads: async () => {
                    resolve();
                    await forgetting;
                },
                loadMessages: async () => [],
                saveMessages: async () => {},
            } as never;
        });

        harness.newestPageGate = async () => {
            throw Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" });
        };
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await act(async () => {
            await forgetStarted;
        });

        // The refusal is public. While the saved copy is still being dropped, the lock is lifted, a read succeeds and shows the chat, and a
        // prompt is queued.
        harness.newestPageGate = undefined;
        act(() => {
            returnedPrompts.allow("t1", Date.now() + 1);
            giveBack(returnedPrompts, "t1", { clientMessageId: "kept", prompt: "Queued after it reopened" });
        });
        stable.offline.refreshTick = 1;
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await vi.waitFor(() => {
            expect(mounted.container?.textContent).toContain("An earlier answer");
        });
        await act(async () => {
            releaseForget?.();
        });

        expect(returnedPrompts.list("t1").map((item) => item.prompt)).toStrictEqual(["Queued after it reopened"]);
        // The late repeat of the old refusal does not blank the chat that reopened since.
        expect(mounted.container?.textContent).toContain("An earlier answer");
    });

    it("treats a start the server refuses for the chat like a refused read: no item is kept or given back", async () => {
        const { ChatError } = await import("@/chat/chat-api");
        const forgotten: string[][] = [];

        stable.offline.cache = {
            forgetThreads: async (ids: string[]) => {
                forgotten.push(ids);
            },
            saveMessages: async () => {},
        } as never;

        await openChat();
        typeInto("Go on");

        await act(async () => {
            buttonNamed("Send")?.click();
            await vi.waitFor(() => {
                expect(harness.settleStart).toBeDefined();
            });
        });
        await act(async () => {
            harness.settleStart?.(new ChatError("Thread not found", { code: "thread_not_found", isRefusal: true, status: 404 }));
            await vi.waitFor(() => {
                expect(returnedPrompts.isRefused("t1")).toBe(true);
            });
        });

        // Nothing of the chat stays on the device to reopen offline.
        expect(forgotten).toContainEqual(["t1"]);
        stable.offline.cache = undefined;

        expect(returnedPrompts.list("t1")).toStrictEqual([]);
        expect(buttonNamed("Resend")).toBeUndefined();
    });

    it("moves a new chat's other returned prompts to its thread when a later send starts it", async () => {
        harness.routeThreadId = "new";
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await sendAndRefuse("First try");
        typeInto("Second try");
        harness.holdStart = false;

        await act(async () => {
            buttonNamed("Send")?.click();
            await vi.waitFor(() => {
                expect(harness.startedIds).toHaveLength(2);
            });
        });

        await vi.waitFor(() => {
            expect(returnedPrompts.list("t1").map((item) => item.prompt)).toStrictEqual(["First try"]);
        });

        expect(returnedPrompts.list("new")).toStrictEqual([]);
        expect(mounted.container?.textContent).toContain("First try");
    });

    it("resends a returned prompt under its own id, leaves the box as it is, and takes the item off once the start answers", async () => {
        await openChat();
        await sendAndRefuse("Go on");
        typeInto("Something else");
        harness.holdStart = false;

        await act(async () => {
            buttonNamed("Resend")?.click();
            await vi.waitFor(() => {
                expect(buttonNamed("Resend")).toBeUndefined();
            });
        });

        expect(harness.startedIds).toHaveLength(2);
        expect(harness.startedIds[1]).toBe(harness.startedIds[0]);
        expect(messageBox().value).toBe("Something else");
        expect(returnedPrompts.list("t1")).toStrictEqual([]);
    });

    it("sends the text of a returned prompt from the box under its id, so the message is saved once", async () => {
        await openChat();
        await sendAndRefuse("Go on");
        typeInto("Go on");
        harness.holdStart = false;

        await act(async () => {
            buttonNamed("Send")?.click();
            await vi.waitFor(() => {
                expect(buttonNamed("Resend")).toBeUndefined();
            });
        });

        expect(harness.startedIds).toHaveLength(2);
        expect(harness.startedIds[1]).toBe(harness.startedIds[0]);
    });

    it("discards a returned prompt without sending it", async () => {
        await openChat();
        await sendAndRefuse("Go on");

        act(() => {
            buttonNamed("Discard")?.click();
        });

        expect(buttonNamed("Resend")).toBeUndefined();
        expect(returnedPrompts.list("t1")).toStrictEqual([]);
        expect(harness.startedIds).toHaveLength(1);
    });

    it("shows no returned prompt of a chat the server refuses", async () => {
        giveBack(returnedPrompts, "t1", { clientMessageId: "a", prompt: "Saved but unseen" });
        harness.newestPageGate = async () => {
            throw Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" });
        };

        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });

        await vi.waitFor(() => {
            expect(returnedPrompts.list("t1")).toStrictEqual([]);
        });

        expect(mounted.container?.textContent).not.toContain("Saved but unseen");
        expect(buttonNamed("Resend")).toBeUndefined();
        harness.newestPageGate = undefined;
    });

    it("keeps a returned prompt when its chat is left, and shows it again when the chat is opened", async () => {
        await openChat();
        await sendAndRefuse("Go on");

        act(() => {
            mounted.root?.unmount();
        });
        mounted.root = createRoot(mounted.container as HTMLElement);

        await openChat();

        expect(mounted.container?.textContent).toContain("Go on");
        expect(buttonNamed("Resend")).toBeDefined();
    });

    const layout = (height: number) => {
        act(() => {
            harness.list.layout?.({ nativeEvent: { layout: { height } } });
        });
    };

    describe("jumping between the person's own messages", () => {
        const own = (id: string, text: string) => {
            return { _creationTime: 1, id, parts: [{ text, type: "text" }], role: "user", status: "success", userId: "u1" };
        };
        const answer = (id: string) => {
            return { _creationTime: 1, id, parts: [{ text: `Answer ${id}`, type: "text" }], role: "assistant", status: "success" };
        };
        /** Scrolls the list to its row at `index`, of many more. */
        const scrollToRow = (index: number) => {
            harness.list.top = index * 100;
            act(() => {
                harness.list.onContentSizeChange?.(0, 5000);
                harness.list.onScroll?.({ nativeEvent: { contentOffset: { y: index * 100 }, contentSize: { height: 5000 }, layoutMeasurement: { height: 100 } } });
            });
        };
        const press = async (name: string) => {
            await act(async () => mounted.container?.querySelector<HTMLButtonElement>(`button[aria-label="${CSS.escape(name)}"]`)?.click());
        };
        const wentTo = () => harness.list.scrollToKey.mock.calls.map(([{ key }]) => key);

        beforeEach(() => {
            harness.announcements = [];
            harness.list.scrollToKey.mockReset().mockResolvedValue();
            harness.list.scrollToEnd.mockClear();
        });

        afterEach(() => {
            harness.hasOlder = false;
            harness.list.top = 0;
            harness.newerMessages = [];
        });

        it("goes up through the person's messages alone, without motion when they asked for less, and says where", async () => {
            // "q1", the chat's first, names nobody: it is not shown to be theirs. "x1" is a colleague's.
            harness.newerMessages = [own("o1", "First of mine"), answer("a2"), { ...own("x1", "A colleague's"), userId: "u2" }, answer("a3"), own("o2", "Second of mine"), answer("a4")];
            await openChat();
            scrollToRow(7);

            await press("Your previous message");
            await press("Your previous message");

            expect(wentTo()).toStrictEqual(["o2", "o1"]);
            expect(harness.list.scrollToKey).toHaveBeenLastCalledWith({ animated: false, key: "o1", viewPosition: 0 });
            expect(harness.announcements).toContain("Your message 1 of 2: First of mine");
        });

        it("reads older messages from the oldest one on, keeps its count open until all are there, and goes on", async () => {
            harness.hasOlder = true;
            harness.newerMessages = [own("o1", "First of mine"), answer("a2")];
            // The fill after the first paint cannot be read; what the tap asks for can.
            harness.olderPage = async () => {
                throw new Error("offline");
            };
            await openChat();
            scrollToRow(2);
            await vi.waitFor(() => {
                expect(mounted.container?.textContent).toContain("1 of 1+");
                expect(mounted.container?.textContent).not.toContain("Loading older messages");
            });

            let hasRefreshed = false;

            // Two pages, as a fill reads them: none of the person's in the first, during which the newest page is read again.
            harness.olderPage = async (cursor) => {
                if (cursor === "oldest") {
                    return { continueCursor: null, isDone: true, page: [own("o0", "Long ago"), answer("a0")] };
                }

                if (!hasRefreshed) {
                    hasRefreshed = true;
                    harness.newestPageServed = false;
                    stable.offline = { ...stable.offline, refreshTick: stable.offline.refreshTick + 1 };
                    mounted.root?.render(createElement(ChatScreen));
                    await vi.waitFor(() => {
                        expect(harness.newestPageServed).toBe(true);
                    });
                }

                return { continueCursor: "oldest", isDone: false, page: [answer("b0")] };
            };
            await press("Your previous message");

            await vi.waitFor(() => {
                expect(wentTo()).toStrictEqual(["o0"]);
            });

            expect(mounted.container?.textContent).toContain("1 of 2");
            expect(mounted.container?.textContent).not.toContain("1 of 2+");
            expect(harness.announcements).not.toContain("Could not load older messages. You appear to be offline.");
        });

        it("lists a picture and a document as they are stored: by what the person asked, or what they sent", async () => {
            const stored = (id: string, order: number, content: unknown[]) => {
                return { _creationTime: order, _id: id, message: { content, role: "user" }, order, status: "success", stepOrder: 0, threadId: "t1", tool: false, userId: "u1" };
            };
            const picture = { data: "https://lunora/files/a.png", filename: "a.png", mediaType: "image/png", type: "file" };
            const rows = [
                stored("o1", 1, [fileOnlyPromptPart(), picture]),
                stored("o2", 2, [documentTextPart("report.pdf", "Quarterly figures"), { text: "What changed?", type: "text" }]),
                stored("o3", 3, [documentTextPart("report.pdf", "Quarterly figures"), fileOnlyPromptPart()]),
            ];

            harness.newerMessages = [...toUIMessages(rows as unknown as Parameters<typeof toUIMessages>[0]) as typeof harness.newerMessages, answer("a2")];
            await openChat();
            scrollToRow(5);
            await press("Your message 3 of 3");

            const listed = [...mounted.container?.querySelectorAll("button") ?? []].map((button) => button.textContent);

            expect(listed).toStrictEqual(expect.arrayContaining(["Image", "What changed?", "File: report.pdf"]));
        });

        it("does not go back to the end when the room changes while a jump from there is on its way, until the person scrolls", async () => {
            harness.newerMessages = [own("o1", "First of mine"), answer("a2")];
            harness.list.scrollToKey.mockReturnValue(new Promise(() => {}));
            await openChat();
            scrollToRow(3);
            await press("Your previous message");

            // The list still reports its end: the scroll has not begun.
            act(() => harness.list.onScroll?.({ nativeEvent: { contentOffset: { y: 4500 }, contentSize: { height: 5000 }, layoutMeasurement: { height: 500 } } }));
            layout(400);
            expect(harness.list.scrollToEnd).not.toHaveBeenCalled();

            act(() => harness.list.onUserScroll?.());
            act(() => harness.list.onScroll?.({ nativeEvent: { contentOffset: { y: 4600 }, contentSize: { height: 5000 }, layoutMeasurement: { height: 400 } } }));
            layout(300);
            expect(harness.list.scrollToEnd).toHaveBeenCalledOnce();
        });
    });

    describe("the message list when the room around it changes", () => {
        beforeEach(async () => {
            harness.list.scrollToEnd.mockClear();
            harness.blurs = 0;
            harness.keyboardListeners = {};
            await openChat();
        });

        /** The list as the native one reports it: its content, and how far it is scrolled. */
        const show = ({ content, offset, room }: { content: number; offset: number; room: number }) => {
            act(() => {
                harness.list.onContentSizeChange?.(0, content);
                harness.list.onScroll?.({ nativeEvent: { contentOffset: { y: offset }, contentSize: { height: content }, layoutMeasurement: { height: room } } });
            });
        };
        const jump = () => mounted.container?.querySelector("button[aria-label='Jump to the latest message']") ?? null;

        it("keeps a list that was at its end at its end when the room shrinks", () => {
            layout(600);
            show({ content: 1000, offset: 400, room: 600 });
            layout(500);

            expect(harness.list.scrollToEnd).toHaveBeenCalledOnce();
        });

        it("leaves a list that was scrolled up where it is", () => {
            layout(600);
            show({ content: 1000, offset: 0, room: 600 });
            layout(500);

            expect(harness.list.scrollToEnd).not.toHaveBeenCalled();
            expect(jump()).not.toBeNull();
        });

        it("still counts as at the end for a second change right after the first, and never shows the jump button", () => {
            layout(600);
            show({ content: 1000, offset: 400, room: 600 });
            layout(500);
            layout(300);

            expect(harness.list.scrollToEnd).toHaveBeenCalledTimes(2);
            expect(jump()).toBeNull();
        });

        it("takes the jump button off a list too low to hold it", () => {
            layout(600);
            show({ content: 1000, offset: 0, room: 600 });
            expect(jump()).not.toBeNull();

            layout(60);

            expect(jump()).toBeNull();
        });

        it("does not scroll a list with no content", () => {
            layout(600);
            show({ content: 0, offset: 0, room: 600 });
            layout(500);

            expect(harness.list.scrollToEnd).not.toHaveBeenCalled();
        });

        it("lets go of the focus when Android's Back closes the keyboard it raised, so the box folds", () => {
            act(() => {
                harness.keyboardListeners.keyboardDidShow?.();
            });
            act(() => {
                harness.keyboardListeners.keyboardDidHide?.();
            });

            expect(harness.blurs).toBe(1);
        });

        it("keeps the focus of a hardware keyboard that never raised the on-screen one", () => {
            act(() => {
                harness.keyboardListeners.keyboardDidHide?.();
            });

            expect(harness.blurs).toBe(0);
        });
    });
});

describe("the chat screen filling its history after the newest page", () => {
    const mounted: { container?: HTMLElement; root?: Root } = {};

    beforeEach(() => {
        // A refusal an earlier test recorded for the chat must not reach this one.
        returnedPrompts.clear();
        harness.hasOlder = true;
        // React reads this to allow `act` outside a testing library.
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
        harness.hasOlder = false;
    });

    it("shows why an older page of the fill could not be read, as Load older messages does", async () => {
        harness.olderPage = async () => {
            throw new Error("The server could not read older messages.");
        };

        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });

        await vi.waitFor(() => {
            expect(mounted.container?.textContent).toContain("The server could not read older messages.");
        });
        expect(mounted.container?.textContent).toContain("An earlier answer");
    });

    it("goes on with the fill it runs when a refresh lands mid-fill, so no older page is asked for twice", async () => {
        const asked: string[] = [];
        let answerOlder: (() => void) | undefined;

        harness.olderPage = async (cursor) => {
            asked.push(cursor);

            if (cursor === "older") {
                // The first older page waits until the refresh has landed.
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
                await new Promise<void>((resolve) => {
                    answerOlder = resolve;
                });

                return {
                    continueCursor: "oldest",
                    isDone: false,
                    page: [{ _creationTime: 0, id: "q0", parts: [{ text: "An older question", type: "text" }], role: "user", status: "success" }],
                };
            }

            return { continueCursor: "", isDone: true, page: [] };
        };

        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });

        await vi.waitFor(() => {
            expect(asked).toStrictEqual(["older"]);
        });

        // A reconnect re-reads the newest page while the fill waits for its first older page.
        const before = stable.offline;

        stable.offline = { ...before, refreshTick: before.refreshTick + 1 };

        await act(async () => {
            mounted.root?.render(createElement(ChatScreen));
        });

        await act(async () => {
            answerOlder?.();
        });

        await vi.waitFor(() => {
            expect(asked).toStrictEqual(["older", "oldest"]);
        });
        expect(mounted.container?.textContent).toContain("An older question");

        stable.offline = before;
    });

    it("drops a newest-page read in flight when a fill's older page finds the chat refused", async () => {
        let refuseOlder: (() => void) | undefined;
        let answerNewest: (() => void) | undefined;

        harness.olderPage = async () => {
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
            await new Promise<void>((resolve) => {
                refuseOlder = resolve;
            });

            throw Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" });
        };

        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });

        await vi.waitFor(() => {
            expect(refuseOlder).toBeDefined();
        });

        // A reconnect re-reads the newest page, which waits while the fill's older page is refused.
        harness.newestPageGate = async () => {
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
            await new Promise<void>((resolve) => {
                answerNewest = resolve;
            });
        };

        const before = stable.offline;

        stable.offline = { ...before, refreshTick: before.refreshTick + 1 };

        try {
            await act(async () => {
                mounted.root?.render(createElement(ChatScreen));
            });
            await vi.waitFor(() => {
                expect(answerNewest).toBeDefined();
            });

            await act(async () => {
                refuseOlder?.();
            });
            await vi.waitFor(() => {
                expect(mounted.container?.textContent).toContain("This chat is locked or no longer available.");
            });

            await act(async () => {
                answerNewest?.();
            });

            expect(mounted.container?.textContent).not.toContain("An earlier answer");
        } finally {
            harness.newestPageGate = undefined;
            stable.offline = before;
        }
    });

    it("neither shows nor saves a fill's older page that lands while a refused chat's saved copy is being dropped", async () => {
        const calls: string[] = [];
        let answerOlder: (() => void) | undefined;
        let finishForget: (() => void) | undefined;
        const before = stable.offline;

        stable.offline = {
            ...before,
            cache: {
                forgetThreads: async () => {
                    calls.push("forget");

                    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
                    await new Promise<void>((resolve) => {
                        finishForget = resolve;
                    });
                },
                loadMessages: async () => [],
                saveMessages: async (_threadId: string, messages: ReadonlyArray<{ id: string }>) => {
                    calls.push(`save:${messages.map((row) => row.id).join(",")}`);
                },
            } as never,
        };
        harness.olderPage = async () => {
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
            await new Promise<void>((resolve) => {
                answerOlder = resolve;
            });

            return {
                continueCursor: "",
                isDone: true,
                page: [{ _creationTime: 0, id: "q0", parts: [{ text: "An older question", type: "text" }], role: "user", status: "success" }],
            };
        };

        try {
            act(() => {
                mounted.root?.render(createElement(ChatScreen));
            });
            await vi.waitFor(() => {
                expect(answerOlder).toBeDefined();
            });

            // A reconnect re-reads the newest page, and the server now refuses the chat.
            harness.newestPageGate = async () => {
                throw Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" });
            };
            stable.offline = { ...stable.offline, refreshTick: before.refreshTick + 1 };

            await act(async () => {
                mounted.root?.render(createElement(ChatScreen));
            });
            await vi.waitFor(() => {
                expect(finishForget).toBeDefined();
            });

            // The fill's page answers while the saved copy is still being dropped.
            await act(async () => {
                answerOlder?.();
            });

            expect(mounted.container?.textContent).not.toContain("An older question");

            await act(async () => {
                finishForget?.();
            });
            await vi.waitFor(() => {
                expect(mounted.container?.textContent).toContain("This chat is locked or no longer available.");
            });

            expect(mounted.container?.textContent).not.toContain("An older question");
            expect(calls.slice(calls.indexOf("forget"))).toStrictEqual(["forget"]);
        } finally {
            harness.newestPageGate = undefined;
            stable.offline = before;
        }
    });

    it("saves an older page's rows with the time its read started, not when it answered", async () => {
        const saved: { id: string; syncedAt?: number }[] = [];
        const clock = { now: 1000 };
        const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock.now);
        let answerOlder: (() => void) | undefined;
        const before = stable.offline;

        stable.offline = {
            ...before,
            cache: {
                forgetThreads: async () => {},
                loadMessages: async () => [],
                saveMessages: async (_threadId: string, messages: ReadonlyArray<{ id: string; syncedAt?: number }>) => {
                    saved.push(...messages);
                },
            } as never,
        };
        harness.olderPage = async (cursor) => {
            if (cursor === "older") {
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
                await new Promise<void>((resolve) => {
                    answerOlder = resolve;
                });

                return {
                    continueCursor: "",
                    isDone: true,
                    page: [{ _creationTime: 0, id: "q0", parts: [{ text: "An older question", type: "text" }], role: "user", status: "success" }],
                };
            }

            return { continueCursor: "", isDone: true, page: [] };
        };

        try {
            act(() => {
                mounted.root?.render(createElement(ChatScreen));
            });

            await vi.waitFor(() => {
                expect(answerOlder).toBeDefined();
            });

            // The older page answers well after it was asked for, as a newer read could land in between.
            clock.now = 9000;

            await act(async () => {
                answerOlder?.();
            });

            await vi.waitFor(() => {
                expect(saved.find((row) => row.id === "q0")?.syncedAt).toBe(1000);
            });
        } finally {
            nowSpy.mockRestore();
            stable.offline = before;
        }
    });
});

describe("the suggested next prompt of a chat", () => {
    const mounted: { container?: HTMLElement; root?: Root } = {};
    const asked = () => harness.live.some(({ name }) => name.endsWith("getCachedFollowupSuggestions"));

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        harness.live = [];
        harness.routeThreadId = "t1";
        returnedPrompts.clear();
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
        harness.newestPageGate = undefined;
        stable.offline.cache = undefined;
    });

    it("is asked for once the chat was read, not for the saved copy, which does not know what a clear cut off", async () => {
        const { promise, resolve } = Promise.withResolvers<undefined>();
        const saved = (id: string, role: string, text: string) => {
            return { createdAt: 1, id, role, shareText: text, status: "success", syncedAt: 1, text, threadId: "t1", updatedAt: 1 };
        };

        stable.offline.cache = {
            forgetThreads: async () => {},
            loadMessages: async () => [saved("q0", "user", "Before the clear"), saved("a0", "assistant", "A saved answer")],
            saveMessages: async () => {},
        } as never;
        harness.newestPageGate = async () => {
            await promise;
        };
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await vi.waitFor(() => expect(mounted.container?.textContent).toContain("A saved answer"));
        act(() => {
            for (const { name, onValue } of harness.live) {
                if (name.endsWith("getHostSession")) {
                    onValue(null);
                }
            }
        });

        expect(asked()).toBe(false);

        resolve(undefined);
        await vi.waitFor(async () => {
            await act(async () => {
                await Promise.resolve();
            });
            expect(asked()).toBe(true);
        });
    });
});

describe("the chat screen of a chat that runs on a computer", () => {
    const mounted: { container?: HTMLElement; root?: Root } = {};
    const session = { _id: "s1", agentKey: "claude", agentLabel: "Claude Code", createdAt: 1, deviceId: "d1", folderId: "f1", folderLabel: "my-app", status: "idle", threadId: "t1" };
    const posted: { body: { text: string }; url: string }[] = [];
    let answer: () => Promise<Response> | Response = () => Response.json({ messageId: "m2", streamId: "s9", streamToken: "x" });

    /** Plays one answer to every live query of that name. */
    const push = (name: string, value: unknown) => {
        act(() => {
            for (const entry of harness.live) {
                if (entry.name.endsWith(name)) {
                    entry.onValue(value);
                }
            }
        });
    };
    const content = () => mounted.container?.textContent ?? "";
    const button = (name: string) => [...mounted.container?.querySelectorAll("button") ?? []].find((entry) => entry.textContent === name || entry.getAttribute("aria-label") === name);
    const open = async (
        over: { canReopen?: boolean; isOneOfSeveral?: true; lastEndReason?: string; loadsHistory?: true; modelNotTaken?: "gone"; move?: { state: string }; projectUntrusted?: true; signedOut?: "locked" | "sign_in"; status?: string; withoutProject?: true } = {},
    ) => {
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await vi.waitFor(() => {
            expect(content()).toContain("An earlier answer");
        });
        push("getHostSession", { ...session, ...over });
    };
    const type = (value: string) => {
        act(() => {
            const box = mounted.container?.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message']");

            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, value);
            box?.dispatchEvent(new Event("input", { bubbles: true }));
        });
    };
    /** Lets the screen settle until `check` passes: each round flushes what React queued. */
    const until = async (check: () => void) => {
        await vi.waitFor(async () => {
            await act(async () => {
                await Promise.resolve();
            });
            check();
        });
    };
    const press = async (name: string, check: () => void) => {
        act(() => {
            button(name)?.click();
        });
        await until(check);
    };

    beforeEach(() => {
        // The running turn is read on a timer (`useHostTurn`).
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        harness.live = [];
        harness.startedIds = [];
        harness.startedModels = [];
        harness.announcements = [];
        harness.routeThreadId = "t1";
        harness.uuids = 0;
        posted.length = 0;
        answer = () => Response.json({ messageId: "m2", streamId: "s9", streamToken: "x" });
        returnedPrompts.clear();
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            posted.push({ body: JSON.parse(init.body as string) as { text: string }, url });

            return answer();
        });
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root?.unmount();
        });
        harness.hostSession = null;
        harness.hostTurn = undefined;
        harness.newestPageGate = undefined;
        harness.newerMessages = [];
        vi.useRealTimers();
        vi.unstubAllGlobals();
        returnedPrompts.clear();
    });

    it("sends the message to the computer, not to the cloud, under the send's own id", async () => {
        await open();
        type("Fix the build");
        await press("Send", () => expect(posted).toHaveLength(1));

        expect(posted).toStrictEqual([{ body: { requestId: "client-message-id-1", text: "Fix the build", threadId: "t1", typed: true }, url: "https://lunora/hosts/send" }]);
        expect(harness.startedIds).toStrictEqual([]);
        expect(content()).toContain("Claude Code · my-app · Ready");
        // The agent takes text only.
        expect(button("+")).toBeUndefined();
    });

    it("asks the server where a message goes when it is sent before the session was read", async () => {
        harness.hostSession = session;
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        await vi.waitFor(() => {
            expect(content()).toContain("An earlier answer");
        });
        type("Fix the build");
        await press("Send", () => expect(posted).toHaveLength(1));

        expect(harness.startedIds).toStrictEqual([]);
    });

    it("says how far the message got, Working only once the agent runs, then shows the saved reply in the turn's place", async () => {
        await open();
        harness.hostTurn = { text: "" };
        push("getActiveStreamForThread", { hostState: "accepted", streamId: "s9" });
        await until(() => {
            expect(content()).toContain("Sending to your computer");
        });

        expect(content()).not.toContain("Working");
        // The agent takes one message at a time.
        expect(button("Send")).toBeUndefined();
        expect(content()).toContain("The agent is still working on the last message.");

        harness.hostTurn = {
            hostActivity: { tools: [{ status: "in_progress", title: "Run the tests" }] },
            text: "Looking at it.",
        };
        push("getActiveStreamForThread", { hostState: "running", streamId: "s9" });
        act(() => {
            vi.advanceTimersByTime(HOST_TURN_POLL_MS);
        });
        await until(() => {
            expect(content()).toContain("Working: Run the tests");
        });

        expect(content()).toContain("Looking at it.");

        harness.newerMessages = [{ _creationTime: 3, id: "a2", parts: [{ text: "Looking at it. Done.", type: "text" }], role: "assistant", status: "success" }];
        push("getActiveStreamForThread", null);
        push("getHostSession", { ...session, lastEndedReason: "finished", lastEndStreamId: "s9" });
        await until(() => {
            expect(content()).toContain("Looking at it. Done.");
        });

        expect(content().split("Looking at it.")).toHaveLength(2);
        expect(harness.announcements).toStrictEqual(["Sending to your computer", "Working", "The agent finished."]);
    });

    it("says that the agent's own model server is what the turn waits for, until it is back", async () => {
        await open();
        harness.hostTurn = { hostActivity: { tools: [], waitsForServer: true }, text: "" };
        push("getActiveStreamForThread", { hostState: "received", streamId: "s9" });
        await until(() => {
            expect(content()).toContain("Waiting for the linked server on your computer");
        });

        harness.hostTurn = { text: "Looking at it." };
        act(() => {
            vi.advanceTimersByTime(HOST_TURN_POLL_MS);
        });
        await until(() => {
            expect(content()).toContain("Waiting for the agent");
        });

        expect(content()).not.toContain("linked server");
    });

    it("says how long a silent agent has given no sign, aloud only once, until it moves again", async () => {
        await open();
        harness.hostTurn = { hostActivity: { silentMinutes: 12, tools: [] }, text: "" };
        push("getActiveStreamForThread", { hostState: "running", streamId: "s9" });
        await until(() => {
            expect(content()).toContain("No sign from it for 12 min. Stop ends its turn.");
        });

        harness.hostTurn = { hostActivity: { silentMinutes: 13, tools: [] }, text: "" };
        act(() => {
            vi.advanceTimersByTime(HOST_TURN_POLL_MS);
        });
        await until(() => {
            expect(content()).toContain("No sign from it for 13 min.");
        });
        expect(harness.announcements.filter((said) => said === "The agent may be stuck.")).toHaveLength(1);

        harness.hostTurn = { text: "Looking at it." };
        act(() => {
            vi.advanceTimersByTime(HOST_TURN_POLL_MS);
        });
        await until(() => {
            expect(content()).toContain("Looking at it.");
        });
        expect(content()).not.toContain("No sign from it");
    });

    it("keeps a refused message with the reason, and never sends it to the cloud instead", async () => {
        answer = () => Response.json({ error: "offline" }, { status: 409 });
        await open();
        type("Fix the build");
        await press("Send", () => expect(button("Resend")).toBeDefined());

        expect(content()).toContain("Your computer is offline. Open Neore on it and try again.");
        expect(content()).not.toContain("may have been sent");
        expect(posted).toHaveLength(1);
        expect(harness.startedIds).toStrictEqual([]);
    });

    describe("comments on the agent's diff", () => {
        const said = diffCommentsText();
        const comment = (text: string) => {
            act(() => {
                diffComments.start("t1", { messageId: "a1", path: "src/a.ts" });
                diffComments.type("t1", text);
                diffComments.save("t1");
            });
        };
        const drafted = () => diffComments.get("t1").comments.map(({ text }) => text);

        afterEach(() => {
            diffComments.clear();
        });

        it("go out beside the message box, and leave the draft when the computer has them, not before", async () => {
            answer = () => Response.json({ error: "offline" }, { status: 409 });
            await open();
            type("my own words");
            comment("Why?");
            await press(said.send, () => expect(button("Resend")).toBeDefined());

            expect(drafted()).toStrictEqual(["Why?"]);

            // Pressed again in the draft, it is the same message, under the same id. What was added meanwhile is not in it.
            answer = () => {
                comment("One more");

                return Response.json({ messageId: "m2", streamId: "s9", streamToken: "x" });
            };
            await press(said.send, () => expect(posted).toHaveLength(2));
            await until(() => expect(drafted()).toStrictEqual(["One more"]));

            expect(posted[1]).toStrictEqual(posted[0]);
            expect(posted[0]?.body).not.toHaveProperty("typed");
            expect(posted[0]?.body.text).toBe("I reviewed the changes you made and have 1 comment on the diff. Please address it.\n\nComment 1 on src/a.ts (the whole file):\nWhy?");
            expect(returnedPrompts.entries()).toStrictEqual([]);
            expect(mounted.container?.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message']")?.value).toBe("my own words");
        });

        it("leave the draft too when the returned message is resent instead", async () => {
            answer = () => Response.json({ error: "offline" }, { status: 409 });
            await open();
            comment("Why?");
            await press(said.send, () => expect(button("Resend")).toBeDefined());

            answer = () => Response.json({ messageId: "m2", streamId: "s9", streamToken: "x" });
            await press("Resend", () => expect(drafted()).toStrictEqual([]));

            expect(posted).toHaveLength(2);
        });

        it("are never written to the phone, and are not sent twice once the draft was changed", async () => {
            answer = () => Response.json({ error: "offline" }, { status: 409 });
            await open();
            comment("Why?");
            await press(said.send, () => expect(button("Resend")).toBeDefined());

            expect(returnedPrompts.entries().map(({ item }) => item.memoryOnly)).toStrictEqual(["review"]);

            comment("One more");
            await press(said.send, () => expect(posted).toHaveLength(2));
            await until(() => expect(button("Resend")).toBeDefined());

            // The message of one comment is gone: the one of two says it too.
            expect(returnedPrompts.entries()).toHaveLength(1);
            expect(returnedPrompts.entries()[0]?.item.prompt).toContain("have 2 comments");
        });

        it("go out whole at the greatest length a message may have", async () => {
            await open();
            const words = "x".repeat(990);
            const commentOf = (_: unknown, index: number): DiffComment => {
                return { id: String(index), messageId: "a1", path: "src/a.ts", text: words };
            };
            const isShort = (count: number) => composeDiffComments(Array.from({ length: count }, commentOf)).ok;
            let longest = 1;

            while (isShort(longest + 1)) {
                longest += 1;
            }

            for (let index = 0; index < longest; index += 1) {
                comment(words);
            }

            answer = () => Response.json({ messageId: "m2", streamId: "s9", streamToken: "x" });
            await press(said.send, () => expect(posted).toHaveLength(1));

            expect(posted[0]?.body.text.length).toBeGreaterThan(25_000);
            await until(() => expect(drafted()).toStrictEqual([]));
        });

        it.each([
            ["has ended", { status: "ended" }, hostRunText().session_ended],
            ["moves to its worktree", { move: { state: "running" } }, hostRunText().moving],
        ])("wait while the session %s, with the reason, and stay", async (_name, over, why) => {
            await open(over);
            comment("Why?");

            expect(button(said.send)?.disabled).toBe(true);
            expect(content()).toContain(why);
            expect(drafted()).toStrictEqual(["Why?"]);
            expect(posted).toHaveLength(0);
        });

        it("go with a chat that is refused", async () => {
            await open();
            comment("Why?");
            act(() => returnedPrompts.forget("t1"));

            expect(drafted()).toStrictEqual([]);
            expect(button(said.send)).toBeUndefined();
        });
    });

    it("resends a message an earlier run left under its id, and drops it when the computer had it already", async () => {
        await open();
        act(() => {
            returnedPrompts.restore([
                { chat: "t1", createdAt: 1, item: { clientMessageId: "first-id", id: "left-1", mayHaveBeenSent: true, prompt: "Fix the build", reason: "The app was closed.", threadId: "t1" } },
            ]);
        });

        expect(posted).toHaveLength(0);

        answer = () => Response.json({ duplicate: true, messageId: "m2", streamId: "s9", streamToken: "x" });
        await press("Resend", () => expect(posted).toHaveLength(1));

        expect(posted[0]?.body).toStrictEqual({ requestId: "first-id", text: "Fix the build", threadId: "t1" });
        expect(returnedPrompts.entries()).toStrictEqual([]);
    });

    it("sends nothing before the message is on the phone", async () => {
        let written = (): void => {};
        const { stop } = unsentKeeper.bind(
            Promise.resolve({
                loadUnsentPrompts: async () => [],
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- not in this package's TypeScript lib
                saveUnsentPrompts: async () => await new Promise<void>((resolve) => {
                    written = resolve;
                }),
            }),
        );

        try {
            answer = () => Response.json({ messageId: "m2", streamId: "s9", streamToken: "x" });
            await open();
            type("Fix the build");
            await press("Send", () => expect(returnedPrompts.entries()).toHaveLength(1));
            expect(posted).toHaveLength(0);

            written();
            await until(() => {
                expect(posted).toHaveLength(1);
            });
            written();
        } finally {
            stop();
        }
    });

    describe("whose agent is opening its session again", () => {
        const starting = () => Response.json({ error: "session_starting" }, { status: 409 });
        const pause = async (ms: number) => {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(ms);
            });
        };

        beforeEach(async () => {
            vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
            answer = starting;
            await open({ canReopen: true, status: "ended" });
            type("Fix the build");
            await press("Send", () => expect(posted).toHaveLength(1));
        });

        it("keeps the message on screen and sends it by itself, once, when the session is ready", async () => {
            expect(content()).toContain("Fix the build");
            expect(content()).not.toContain("Try again");
            expect(button("Resend")).toBeUndefined();

            answer = () => Response.json({ messageId: "m2", streamId: "s9", streamToken: "x" });
            await pause(START_IN_PROGRESS_RETRY_MS);
            await pause(SESSION_STARTING_WAIT_MS);

            expect(posted.map(({ body }) => body)).toStrictEqual([
                { requestId: "client-message-id-1", text: "Fix the build", threadId: "t1", typed: true },
                { requestId: "client-message-id-1", text: "Fix the build", threadId: "t1", typed: true },
            ]);
            expect(returnedPrompts.list("t1")).toStrictEqual([]);
        });

        it("is kept for the phone while it waits, as a message on its way, and no more once it went", async () => {
            expect(returnedPrompts.entries()).toMatchObject([
                { chat: "t1", item: { clientMessageId: "client-message-id-1", prompt: "Fix the build", threadId: "t1" }, state: "sending" },
            ]);

            answer = () => Response.json({ messageId: "m2", streamId: "s9", streamToken: "x" });
            await pause(START_IN_PROGRESS_RETRY_MS);

            expect(posted).toHaveLength(2);
            expect(returnedPrompts.entries()).toStrictEqual([]);
        });

        it("gives the message back with the reason when the session cannot start", async () => {
            answer = () => Response.json({ error: "offline" }, { status: 409 });
            await pause(START_IN_PROGRESS_RETRY_MS);

            expect(button("Resend")).toBeDefined();
            expect(content()).toContain("Your computer is offline.");
            expect(content()).not.toContain("may have been sent");
        });

        it("says that it waits, and gives the message back at once when the person cancels", async () => {
            expect(content()).toContain("Starting the agent. Your message goes out once it is up.");

            await press("Cancel this message", () => expect(button("Resend")).toBeDefined());
            await pause(SESSION_STARTING_WAIT_MS);

            expect(posted).toHaveLength(1);
            expect(button("Cancel this message")).toBeUndefined();
            expect(returnedPrompts.list("t1")).toMatchObject([{ clientMessageId: "client-message-id-1", prompt: "Fix the build", reason: STOPPED_BEFORE_SENDING_MESSAGE }]);
        });

        it("waits for as long as the agent loads a long chat, and says so", async () => {
            push("getHostSession", { ...session, loadsHistory: true, status: "starting" });
            await pause(3 * SESSION_STARTING_WAIT_MS);

            expect(button("Resend")).toBeUndefined();
            expect(content()).toContain("Loading history");
            expect(content()).toContain("The agent is loading this chat's history, which can take minutes.");

            answer = () => Response.json({ messageId: "m2", streamId: "s9", streamToken: "x" });
            push("getHostSession", session);
            await pause(START_IN_PROGRESS_RETRY_MS);

            expect(returnedPrompts.list("t1")).toStrictEqual([]);
            expect(content()).not.toContain("Loading history");
        });

        it("stops the load, and gives the message back instead of sending it to a fresh agent", async () => {
            push("getHostSession", { ...session, loadsHistory: true, status: "starting" });
            await press("Stop loading", () => expect(button("Resend")).toBeDefined());

            const sent = posted.length;

            expect(harness.mutations).toContainEqual(["cancelHostTurn", { start: true, threadId: "t1" }]);

            push("getHostSession", { ...session, canReopen: true, status: "ended" });
            await pause(SESSION_STARTING_WAIT_MS);

            expect(posted).toHaveLength(sent);
            expect(button("Stop loading")).toBeUndefined();
            expect(returnedPrompts.list("t1")).toMatchObject([{ prompt: "Fix the build" }]);
        });

        it("gives the message back when another screen stops all agents of its message, so it goes to no fresh agent", async () => {
            act(() => giveBackWaiting("another chat"));
            await pause(0);
            expect(button("Resend")).toBeUndefined();

            act(() => giveBackWaiting("t1"));
            await until(() => expect(button("Resend")).toBeDefined());
            await pause(SESSION_STARTING_WAIT_MS);

            expect(posted).toHaveLength(1);
            expect(returnedPrompts.list("t1")).toMatchObject([{ prompt: "Fix the build", reason: STOPPED_BEFORE_SENDING_MESSAGE }]);
        });

        it("goes on with a message the server took before the cancel reached it", async () => {
            let take: (() => void) | undefined;

            answer = async () => {
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
                await new Promise<void>((resolve) => {
                    take = resolve;
                });

                return Response.json({ messageId: "m2", streamId: "s9", streamToken: "x" });
            };
            await pause(START_IN_PROGRESS_RETRY_MS);
            await press("Cancel this message", () => expect(take).toBeDefined());
            await act(async () => {
                take?.();
            });

            expect(posted).toHaveLength(2);
            expect(returnedPrompts.list("t1")).toStrictEqual([]);
            expect(button("Resend")).toBeUndefined();
            expect(button("Cancel this message")).toBeUndefined();
        });

        it("stops waiting when the chat is left, and keeps the message for that chat alone", async () => {
            act(() => {
                mounted.root?.unmount();
            });
            await pause(SESSION_STARTING_WAIT_MS);

            expect(posted).toHaveLength(1);
            expect(returnedPrompts.list("t1")).toMatchObject([{ clientMessageId: "client-message-id-1", prompt: "Fix the build", threadId: "t1" }]);
        });
    });

    it("says why the computer never answered, from the saved failure", async () => {
        harness.newerMessages = [{ _creationTime: 3, error: "The computer did not answer.", id: "a2", parts: [], role: "assistant", status: "failed" }];
        await open();

        expect(content()).toContain("The computer did not answer.");
    });

    it("says in its own words why an answer is missing or cut off, apart from the agent's", async () => {
        harness.newerMessages = [
            { _creationTime: 3, error: "Saved in English.", hostStop: "refusal", id: "a2", parts: [], role: "assistant", status: "failed" },
            { _creationTime: 4, error: "Saved in English.", hostStop: "max_tokens", id: "a3", parts: [{ text: "Half an ans", type: "text" }], role: "assistant", status: "failed" },
        ];
        await open();

        expect(content()).toContain("The agent declined to go on with this message.");
        expect(content()).toContain("Half an ans");
        expect(content()).toContain("The agent stopped at its output limit, so its answer may be cut off.");
        expect(content()).not.toContain("Saved in English.");
    });

    it("says that an answer was lost, and shows the saved error for a reason this app is too old to know", async () => {
        harness.newerMessages = [
            { _creationTime: 3, error: "Lost, in English.", hostStop: "lost", id: "a2", parts: [], role: "assistant", status: "success" },
            { _creationTime: 4, error: "Saved in English.", hostStop: "a_newer_word", id: "a3", parts: [], role: "assistant", status: "failed" },
        ];
        await open();

        expect(content()).toContain("The agent's answer did not arrive: its computer could not reach Neore for too long.");
        expect(content()).toContain("Saved in English.");
        expect(content()).not.toContain("Lost, in English.");
    });

    it("offers Continue after a turn that was cut off, and leaves the typed text alone", async () => {
        await open({ lastEndReason: "timeout" });
        type("My next idea");
        await press("Continue", () => expect(posted).toHaveLength(1));

        // Said as the person's: for words that nobody vouches for, Claude Code is started again, and what it left running ends.
        expect(posted[0]?.body).toMatchObject({ own: true, text: "Continue where you left off." });
        expect(posted[0]?.body).not.toHaveProperty("typed");
        expect(mounted.container?.querySelector("textarea")?.value).toBe("My next idea");
    });

    it.each([
        ["has ended", { status: "ended" }, "This session has ended. Start a new one to go on."],
        ["is moving to its worktree", { move: { state: "copying" } }, "This chat is moving to its worktree. You can send in a moment."],
    ])("takes no message in a session that %s, and says why", async (_case, over, reason) => {
        await open({ lastEndReason: "timeout", ...over });
        type("Fix the build");

        expect(button("Send")?.disabled).toBe(true);
        expect(button("Continue")).toBeUndefined();
        expect(content()).toContain(reason);
    });

    it("takes a message in a session whose agent never opened: the server opens a new one", async () => {
        await open({ canReopen: true, status: "ended" });

        expect(content()).toContain("Claude Code · my-app · Ready");

        type("Fix the build");
        await press("Send", () => expect(posted).toHaveLength(1));
    });

    it.each([
        ["the project is not trusted there", { projectUntrusted: true as const }, "trust the project under Coding agents"],
        ["it does not offer the chosen model", { modelNotTaken: "gone" as const }, "Your message was not sent on another model."],
        ["it is signed out there", { signedOut: "sign_in" as const }, "The agent is signed out."],
    ])("says why the agent did not start when %s, and still takes the next message", async (_case, over, reason) => {
        await open({ canReopen: true, status: "ended", ...over });

        expect(content()).toContain(reason);
        expect(content()).toContain("Claude Code · my-app · Ended");
        type("Fix the build");
        await press("Send", () => expect(posted).toHaveLength(1));
    });

    describe("of a message that went to several agents", () => {
        beforeEach(() => {
            harness.mutations = [];
        });

        afterEach(() => {
            Reflect.deleteProperty(stable.router, "push");
        });

        const run = [
            { agentLabel: "Claude Code", liveStreamId: "s1", modelName: "Opus", state: "working", threadId: "t1" },
            { agentLabel: "Claude Code", liveStreamId: "s2", modelName: "Sonnet", state: "waiting", threadId: "t2" },
            { agentLabel: "Codex", state: "ready", threadId: "t3" },
        ];
        /** The server lists the run. */
        const answerRun = (): void => push("getRun", run);

        it("folds the others behind one line, says where each stands, and opens one", async () => {
            const opened = vi.fn();

            Object.assign(stable.router, { push: opened });
            await open({ isOneOfSeveral: true });
            answerRun();

            expect(content()).toContain("Agents of this message · 3 · Working: 2");
            expect(content()).not.toContain("Claude Code (Sonnet)");
            await press("Agents of this message · 3 · Working: 2", () => expect(content()).toContain("Claude Code (Sonnet)"));
            expect(content()).toContain("Waiting for you");

            await press("CodexReady", () => expect(opened).toHaveBeenCalledExactlyOnceWith("/chat/t3"));
        });

        it("stops each that runs with its own Stop, and says so", async () => {
            await open({ isOneOfSeveral: true });
            answerRun();
            await press("Agents of this message · 3 · Working: 2", () => expect(button("Stop all")).toBeDefined());
            await press("Stop all", () => expect(content()).toContain("All agents of this message were asked to stop."));

            expect(harness.mutations.filter(([name]) => name === "cancelHostTurn")).toEqual([
                ["cancelHostTurn", { streamId: "s1", threadId: "t1" }],
                ["cancelHostTurn", { streamId: "s2", threadId: "t2" }],
            ]);
        });

        it("sends one Stop to each for two presses, and says nothing of it any more once an agent works again", async () => {
            await open({ isOneOfSeveral: true });
            answerRun();
            await press("Agents of this message · 3 · Working: 2", () => expect(button("Stop all")).toBeDefined());
            act(() => {
                button("Stop all")?.click();
                button("Stop all")?.click();
            });
            await until(() => expect(content()).toContain("All agents of this message were asked to stop."));

            expect(harness.mutations.filter(([name]) => name === "cancelHostTurn")).toHaveLength(2);

            // An answer from before the stop took hold, and one after it.
            answerRun();
            push("getRun", [{ ...run[0], liveStreamId: undefined }, { ...run[1], liveStreamId: undefined }, run[2]]);
            expect(content()).toContain("All agents of this message were asked to stop.");

            push("getRun", [run[0], { ...run[1], liveStreamId: "s3" }, run[2]]);
            expect(content()).not.toContain("All agents of this message were asked to stop.");
        });

        it("is not asked about for a chat that was started alone", async () => {
            await open();

            expect(harness.live.some(({ name }) => name.endsWith("getRun"))).toBe(false);
        });
    });

    it("says of a chat that a program started what it goes without", async () => {
        await open({ status: "idle", withoutProject: true });

        expect(content()).toContain("so it does not use the project's own agent settings");
    });

    it("says it at the message box, and once, in a session that takes no message", async () => {
        await open({ projectUntrusted: true, status: "ended" });
        type("Fix the build");

        expect(button("Send")?.disabled).toBe(true);
        expect(content()).toContain("Claude Code · my-app · Ended");
        expect(content().split("trust the project under Coding agents")).toHaveLength(2);
    });

    it("shows nothing of the computer once the chat is refused", async () => {
        answer = () => Response.json({ error: "locked" }, { status: 403 });
        await open();
        harness.newestPageGate = async () => {
            throw Object.assign(new Error("Thread is locked"), { data: { code: "THREAD_LOCKED" } });
        };
        type("Fix the build");
        await press("Send", () => expect(content()).toContain("This chat is locked or no longer available."));

        expect(content()).not.toContain("my-app");
        expect(returnedPrompts.list("t1")).toStrictEqual([]);

        // Typing and sending again clears the notice, not the refusal.
        type("Fix the build");
        await press("Send", () => expect(content()).toContain("This chat is locked"));

        expect(content()).not.toContain("my-app");
    });
});

describe("the chat screen's title", () => {
    const mounted: { container?: HTMLElement; root?: Root } = {};
    const action = Promise.withResolvers<string>();
    const back = vi.fn<() => void>();

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        harness.showsHeader = true;
        harness.routeThreadId = "t1";
        back.mockClear();
        Object.assign(stable.router, { back, canGoBack: () => true, replace: back });
        Object.assign(stable.client, {
            action: async () => await action.promise,
            subscribe: (query: { __lunoraRef: string }, _args: unknown, onValue: (value: unknown) => void) => {
                // eslint-disable-next-line no-underscore-dangle -- the client's own name for the query's path
                if (query.__lunoraRef.endsWith("getThread")) {
                    onValue({ status: "active", title: "Fix the build", userId: "u1" });
                }

                return () => {};
            },
        });
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        harness.showsHeader = false;
    });

    it("stops a voice note that plays when the chat is left", () => {
        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        stable.closeVoice.mockClear();

        act(() => mounted.root?.unmount());

        expect(stable.closeVoice).toHaveBeenCalledTimes(1);
    });

    it("closes no other screen when the chat was left before its archive was answered", async () => {
        const press = (label: string) => {
            act(() => {
                [...mounted.container?.querySelectorAll("button") ?? []].find((button) => button.textContent?.startsWith(label))?.click();
            });
        };

        act(() => {
            mounted.root?.render(createElement(ChatScreen));
        });
        press("Fix the build");
        press("Archive");
        act(() => {
            mounted.root?.unmount();
        });
        await act(async () => {
            action.resolve("ok");
            await action.promise;
        });

        expect(back).not.toHaveBeenCalled();
    });
});
