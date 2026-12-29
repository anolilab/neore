// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deleted, disk, fileSystem } from "./disk-test-kit";
import { useVoiceInput } from "./use-voice-input";
import { VOICE_NETWORK_CODE, VoiceError } from "./voice-input";

/** A promise the test settles by hand: each await of a press is held at one of these while the screen goes. */
const deferred = <T>() => {
    let resolve: (value: T) => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` needs Node 22.11; the package allows 22.0
    const promise = new Promise<T>((_resolve) => {
        resolve = _resolve;
    });

    return { promise, resolve };
};

const native = vi.hoisted(() => {
    return {
        created: 0,
        /** The options each recorder was made with, as the hook passed them to the native constructor. */
        createdWith: [] as unknown[],
        prepare: undefined as Promise<void> | undefined,
        /** Each time it was started, or went on, with the options it got. */
        records: [] as unknown[],
        released: 0,
        /** Tells the hook what the recorder reports by itself. */
        report: (_event: { isFinished: boolean }) => {},
        /** What the recorder says of itself while it records. */
        status: { canRecord: true, durationMillis: 0, isRecording: true, mediaServicesDidReset: false },
    };
});

const audio = vi.hoisted(() => {
    return {
        getRecordingPermissionsAsync: vi.fn(async () => {
            return { granted: true };
        }),
        requestRecordingPermissionsAsync: vi.fn(async () => {
            return { granted: true };
        }),
        setAudioModeAsync: vi.fn(async (_mode: { allowsBackgroundRecording?: boolean; allowsRecording: boolean }) => {}),
        setIsAudioActiveAsync: vi.fn(async (_isActive: boolean) => {}),
    };
});

// eslint-disable-next-line no-restricted-syntax -- the lock asks through a native module; nothing leaves the app here
vi.mock(import("../app-lock/phone-lock"), () => ({ appLock: { handOff: async <T>(work: () => Promise<T>) => await work() } } as never));

// The recorder and the audio session are native modules that cannot load in Node; these count what a press makes.
// eslint-disable-next-line no-restricted-syntax -- expo-audio is a native module; there is nothing to inject into the hook
vi.mock(import("expo-audio"), () => {
    // The hook calls it with `new`, so a function, not an arrow: the object it returns is the recorder.
    const AudioRecorder = function AudioRecorder(options: unknown) {
        native.created += 1;
        native.createdWith.push(options);

        let isReleased = false;

        return {
            addListener: (_event: string, listener: typeof native.report) => {
                native.report = listener;
            },
            getStatus: () => native.status,
            pause: () => {},
            prepareToRecordAsync: async () => {
                await native.prepare;
            },
            record: (start?: unknown) => {
                native.records.push(start);
            },
            release: () => {
                isReleased = true;
                native.released += 1;
            },
            stop: async () => {},
            // A released native object can refuse to answer: this one throws, as the worst case.
            get uri() {
                if (isReleased) {
                    throw new Error("The recorder was released.");
                }

                return "file:///clip.m4a";
            },
        };
    };

    return {
        AudioModule: { AudioRecorder },
        AudioQuality: { LOW: 0 },
        IOSOutputFormat: { MPEG4AAC: "aac " },
        ...audio,
    } as never;
});

// The option mapping (`createRecordingOptions`) is expo-audio's real one; it reads the platform from `expo`, whose
// native modules cannot load in Node, so only the platform is stubbed, and each test sets it.
const platform = vi.hoisted(() => {
    return { OS: "ios" };
});

// eslint-disable-next-line no-restricted-syntax -- `expo` loads native modules; the mapping needs only the platform
vi.mock(import("expo"), () => ({ Platform: platform }) as never);

// eslint-disable-next-line no-restricted-syntax -- the file system is a native module; no clip is written here
vi.mock(import("expo-file-system"), () => fileSystem as never);
// eslint-disable-next-line no-restricted-syntax -- the folder is a native module's
vi.mock(import("@/offline/no-backup-folder"), () => {
    return { noBackupFolder: async () => "/no-backup" };
});

/** Whether the app is in front, and what hears that it moved. */
const app = vi.hoisted(() => {
    return { listeners: new Set<() => void>(), state: "active" };
});

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    AppState: {
        addEventListener: (_event: string, listener: () => void) => {
            app.listeners.add(listener);

            return { remove: () => app.listeners.delete(listener) };
        },
        get currentState() {
            return app.state;
        },
    },
}) as never);

/** Recordings on their way to the server, each settled by the test. */
const sending = vi.hoisted(() => {
    return { calls: [] as { durationMs: number; reject: (error: Error) => void; resolve: (text: string) => void; signal: AbortSignal; uri: string }[] };
});

// eslint-disable-next-line no-restricted-syntax -- the bytes go out through the native file system
vi.mock(import("./send-recording"), () => ({
    sendRecording: async (input: { durationMs: number; signal: AbortSignal; uri: string }) =>
        await new Promise<string>((resolve, reject) => {
            sending.calls.push({ ...input, reject, resolve });
        }),
} as never));

const allowance = vi.hoisted(() => {
    return { action: vi.fn<() => Promise<{ secondsLeft: number }>>() };
});

// eslint-disable-next-line no-restricted-syntax -- the client opens a socket on import; no request is made here
vi.mock(import("../lib/lunora"), () => ({ getClient: () => allowance } as never));

const hook: Partial<ReturnType<typeof useVoiceInput>> = {};
const texts: string[] = [];

const keep = (voice: ReturnType<typeof useVoiceInput>) => {
    Object.assign(hook, voice);
};

const addText = (text: string) => {
    texts.push(text);
};

const Composer = ({ chatKey }: { chatKey?: string }) => {
    keep(useVoiceInput({ chatKey, onText: addText }));

    return null;
};

describe(useVoiceInput, () => {
    const mounted: { root?: Root } = {};

    const mount = (chatKey?: string) => {
        act(() => {
            mounted.root?.render(createElement(Composer, { chatKey }));
        });
    };

    const unmount = () => {
        act(() => {
            mounted.root?.unmount();
        });
    };

    beforeEach(() => {
        native.created = 0;
        native.createdWith = [];
        platform.OS = "ios";
        native.released = 0;
        deleted.length = 0;
        native.prepare = undefined;
        native.records = [];
        disk.clear();
        disk.set("file:///clip.m4a", 0);
        app.state = "active";
        native.status = { canRecord: true, durationMillis: 0, isRecording: true, mediaServicesDidReset: false };
        sending.calls = [];
        texts.length = 0;
        vi.clearAllMocks();
        allowance.action.mockResolvedValue({ secondsLeft: 600 });
        // React reads this to allow `act` outside a testing library.
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mounted.root = createRoot(document.createElement("div"));
    });

    it("makes no recorder when the screen goes while the permission is read", async () => {
        const permission = deferred<{ granted: boolean }>();

        audio.getRecordingPermissionsAsync.mockReturnValueOnce(permission.promise);
        mount();

        const pressing = hook.start?.();

        unmount();
        permission.resolve({ granted: true });
        await pressing;

        expect(native.created).toBe(0);
        expect(audio.setAudioModeAsync).not.toHaveBeenCalled();
    });

    it("makes no recorder and gives the session back when the screen goes while it switches to recording", async () => {
        const switching = deferred<undefined>();

        audio.setAudioModeAsync.mockReturnValueOnce(switching.promise);
        mount();

        const pressing = hook.start?.();

        await act(async () => {
            await Promise.resolve();
        });
        unmount();
        switching.resolve(undefined);
        await pressing;

        expect(native.created).toBe(0);
        expect(audio.setAudioModeAsync.mock.calls.map(([mode]) => mode.allowsRecording)).toStrictEqual([true, false]);
    });

    it("releases a recorder the screen left mid-prepare once the prepare has settled, not before", async () => {
        const preparing = deferred<undefined>();

        native.prepare = preparing.promise;
        mount();

        const pressing = hook.start?.();

        await vi.waitFor(() => {
            expect(native.created).toBe(1);
        });
        unmount();

        expect(native.released).toBe(0);

        preparing.resolve(undefined);
        await pressing;

        expect(native.released).toBe(1);
        expect(audio.setAudioModeAsync.mock.calls.at(-1)?.[0].allowsRecording).toBe(false);
    });

    it("deletes the clip of a press whose screen went mid-prepare, though the released recorder no longer answers", async () => {
        const preparing = deferred<undefined>();

        native.prepare = preparing.promise;
        mount();

        const pressing = hook.start?.();

        await vi.waitFor(() => {
            expect(native.created).toBe(1);
        });
        unmount();
        preparing.resolve(undefined);
        await pressing;

        expect(native.released).toBe(1);
        expect(deleted).toStrictEqual(["file:///clip.m4a"]);
    });

    it.each([
        ["ios", { audioQuality: 0, outputFormat: "aac " }],
        ["android", { audioEncoder: "aac", outputFormat: "mpeg4" }],
    ])("makes the recorder on the first press with the speech options mapped for %s", async (os, platformOptions) => {
        platform.OS = os;
        mount();
        await hook.start?.();
        unmount();

        expect(native.createdWith).toStrictEqual([
            {
                bitRate: 32_000,
                directory: undefined,
                extension: ".m4a",
                fileName: undefined,
                isMeteringEnabled: false,
                numberOfChannels: 1,
                sampleRate: 16_000,
                ...platformOptions,
            },
        ]);
    });

    it("releases the recorder of a screen that goes after it was made, as before", async () => {
        mount();
        await hook.start?.();

        expect(native.created).toBe(1);

        unmount();

        expect(native.released).toBe(1);
    });

    describe("a recording", () => {
        const CLIP = "file:///clip.m4a";

        /** Runs `work` with what it sets off, inside React's `act`. */
        const settled = async (work: () => unknown = () => {}) => {
            await act(async () => {
                await work();
                await vi.advanceTimersByTimeAsync(0);
            });
        };

        const record = async (durationMillis = 5000) => {
            mount();
            await settled(() => hook.start?.());
            native.status = { ...native.status, durationMillis };
        };

        /** Ends the recording and leaves its way to the server open. */
        const recordAndFinish = async (durationMillis?: number) => {
            await record(durationMillis);
            await settled(() => {
                // Not awaited: it settles with the server's answer.
                hook.finish?.();
            });
        };

        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            unmount();
            vi.useRealTimers();
        });

        it("of minutes is sent whole, and its file goes once its words are in the draft", async () => {
            await recordAndFinish(420_000);

            expect(hook.phase).toBe("transcribing");
            expect(sending.calls).toMatchObject([{ durationMs: 420_000, uri: CLIP }]);
            expect(deleted).toStrictEqual([]);

            await settled(() => sending.calls[0]?.resolve(" seven minutes of words "));

            expect(texts).toStrictEqual([" seven minutes of words "]);
            expect(deleted).toStrictEqual([CLIP]);
            expect(hook.phase).toBe("idle");
        });

        it("ends by itself at the limit the server gave it, and keeps running through a pause of the system", async () => {
            allowance.action.mockResolvedValue({ secondsLeft: 90 });
            await record(89_000);
            native.status = { ...native.status, isRecording: false };
            await settled(() => vi.advanceTimersByTimeAsync(5000));

            expect(hook.phase).toBe("recording");
            expect(hook.progress?.()).toStrictEqual({ isPaused: true, limitSeconds: 90, seconds: 89 });

            native.status = { ...native.status, durationMillis: 90_100, isRecording: true };
            await settled(() => vi.advanceTimersByTimeAsync(300));

            expect(sending.calls).toMatchObject([{ durationMs: 90_100 }]);
        });

        it("is stopped and dropped at once when the server will take none, with its reason", async () => {
            allowance.action.mockRejectedValue(new VoiceError("You've used today's voice input allowance.", "TOO_MANY_REQUESTS"));
            await record();

            expect(hook.error).toBe("You've used today's voice input allowance.");
            expect(hook.phase).toBe("idle");
            expect(deleted).toStrictEqual([CLIP]);
            expect(sending.calls).toStrictEqual([]);
        });

        it("stays on the phone when it does not get through, and the same one is sent again", async () => {
            await recordAndFinish();
            await settled(() => sending.calls[0]?.reject(new VoiceError("no answer", VOICE_NETWORK_CODE)));

            expect(hook.phase).toBe("failed");
            expect(hook.error).toContain("still on this phone");
            expect(deleted).toStrictEqual([]);

            // A new press does not record over it.
            await settled(() => hook.start?.());

            expect(native.created).toBe(1);

            await settled(() => {
                hook.retry?.();
            });

            expect(sending.calls).toMatchObject([{ uri: CLIP }, { uri: CLIP }]);
            expect(hook.error).toBeUndefined();

            await settled(() => sending.calls[1]?.resolve("got through"));

            expect(texts).toStrictEqual(["got through"]);
            expect(deleted).toStrictEqual([CLIP]);
        });

        it("is not kept for a person who may not use voice input", async () => {
            await recordAndFinish();
            await settled(() => sending.calls[0]?.reject(new VoiceError("Create an account to use voice input.", "FORBIDDEN")));

            expect(hook.phase).toBe("idle");
            expect(deleted).toStrictEqual([CLIP]);
        });

        it("leaves nothing when it is discarded while it runs, and the next press records", async () => {
            await record();
            await settled(() => hook.discard?.());

            expect(deleted).toStrictEqual([CLIP]);
            expect(hook.phase).toBe("idle");
            expect(hook.error).toBeUndefined();
            expect(audio.setAudioModeAsync.mock.lastCall?.[0].allowsRecording).toBe(false);

            await settled(() => hook.start?.());

            expect(hook.phase).toBe("recording");
            expect(sending.calls).toStrictEqual([]);
        });

        it("adds no words when it is discarded on its way to the server", async () => {
            await recordAndFinish();
            await settled(() => hook.discard?.());

            expect(sending.calls[0]?.signal.aborted).toBe(true);

            await settled(() => sending.calls[0]?.resolve("too late"));

            expect(texts).toStrictEqual([]);
            expect(hook.phase).toBe("idle");
            expect(deleted).toContain(CLIP);
        });

        it("is stopped on its way, and deleted, when the chat is left", async () => {
            await recordAndFinish();
            unmount();

            expect(sending.calls[0]?.signal.aborted).toBe(true);
            expect(deleted).toStrictEqual([CLIP]);
        });

        describe("when the app is left", () => {
            const moveTo = (state: "active" | "background") => {
                app.state = state;

                for (const listener of app.listeners) {
                    listener();
                }
            };

            /** Ends the recorder by itself: its limit, or Stop on the notification. An ended one has no length any more. */
            const endByItself = () => {
                native.status = { ...native.status, canRecord: false, durationMillis: 0, isRecording: false };
                native.report({ isFinished: true });
            };

            it("goes on: every mode allows it, and the recorder holds the limit itself, as no timer may run then", async () => {
                allowance.action.mockResolvedValue({ secondsLeft: 90 });
                await record();
                await settled(() => moveTo("background"));

                expect(hook.phase).toBe("recording");
                expect(audio.setAudioModeAsync.mock.calls.every(([mode]) => mode.allowsBackgroundRecording === true)).toBe(true);
                expect(native.records).toStrictEqual([{ forDuration: 600 }, { forDuration: 90 }]);
            });

            it("is sent whole on the return when it ended meanwhile, with the length it had", async () => {
                await record(5000);
                await settled(() => vi.advanceTimersByTimeAsync(250));
                await settled(() => moveTo("background"));

                // Android runs no timer of the app now: the length is only known from the clock.
                vi.setSystemTime(Date.now() + 60_000);
                await settled(endByItself);

                expect(sending.calls).toStrictEqual([]);
                expect(deleted).toStrictEqual([]);

                await settled(() => moveTo("active"));

                expect(sending.calls).toMatchObject([{ durationMs: 65_000, uri: CLIP }]);

                await settled(() => sending.calls[0]?.resolve("all of it"));

                expect(texts).toStrictEqual(["all of it"]);
            });

            it("is sent once more when leaving cut it off on its way, and only then", async () => {
                await recordAndFinish();
                await settled(() => moveTo("background"));
                await settled(() => sending.calls[0]?.reject(new VoiceError("cut off", VOICE_NETWORK_CODE)));

                expect(sending.calls).toHaveLength(1);

                await settled(() => moveTo("active"));

                expect(sending.calls).toHaveLength(2);

                await settled(() => sending.calls[1]?.reject(new VoiceError("offline", VOICE_NETWORK_CODE)));

                expect(sending.calls).toHaveLength(2);
                expect(hook.phase).toBe("failed");
            });

            it("goes on after a call that paused it, which iOS may not do by itself", async () => {
                await record();
                native.status = { ...native.status, isRecording: false };
                await settled(() => moveTo("background"));

                expect(native.records).toHaveLength(1);

                await settled(() => moveTo("active"));

                expect(audio.setIsAudioActiveAsync).toHaveBeenCalledWith(true);
                expect(native.records).toHaveLength(2);
            });

            it("is offered again in its chat after the system ended the app, and in no other", async () => {
                mount("thread-1");
                await settled(() => hook.start?.());
                native.status = { ...native.status, durationMillis: 42_000 };
                await settled(() => {
                    hook.finish?.();
                });

                const kept = disk.keys().find((uri) => uri.includes("kept-recordings"));

                expect(sending.calls).toMatchObject([{ uri: kept }]);

                // The app ends without a word to the screen: what is on the disk is all there is.
                const left = disk.keys().toArray();

                unmount();

                for (const uri of left) {
                    disk.set(uri, Date.now());
                }

                sending.calls = [];
                mounted.root = createRoot(document.createElement("div"));
                mount("thread-2");
                await settled();

                expect(hook.phase).toBe("idle");

                mount("thread-1");
                await settled();

                expect(hook.phase).toBe("failed");
                expect(hook.error).toContain("not in your message yet");

                await settled(() => {
                    hook.retry?.();
                });

                expect(sending.calls).toMatchObject([{ durationMs: 42_000, uri: kept }]);

                await settled(() => sending.calls[0]?.resolve("still here"));

                expect(texts).toStrictEqual(["still here"]);
                expect(disk.size).toBe(0);
            });
        });
    });
});
