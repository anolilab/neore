// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
        /** The clip files deleted, by path. */
        deleted: [] as string[],
        prepare: undefined as Promise<void> | undefined,
        released: 0,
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
        setAudioModeAsync: vi.fn(async (_mode: { allowsRecording: boolean }) => {}),
    };
});

// The recorder and the audio session are native modules that cannot load in Node; these count what a press makes.
// eslint-disable-next-line no-restricted-syntax -- the lock asks through a native module; nothing leaves the app here
vi.mock(import("../app-lock/phone-lock"), () => ({ appLock: { handOff: async <T>(work: () => Promise<T>) => await work() } } as never));

// eslint-disable-next-line no-restricted-syntax -- expo-audio is a native module; there is nothing to inject into the hook
vi.mock(import("expo-audio"), () => {
    // The hook calls it with `new`, so a function, not an arrow: the object it returns is the recorder.
    const AudioRecorder = function AudioRecorder(options: unknown) {
        native.created += 1;
        native.createdWith.push(options);

        let isReleased = false;

        return {
            getStatus: () => native.status,
            prepareToRecordAsync: async () => {
                await native.prepare;
            },
            record: () => {},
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
vi.mock(import("expo-file-system"), () => {
    // Called with `new` by the hook, like the recorder above.
    const File = function File(uri: string) {
        return {
            delete: () => {
                native.deleted.push(uri);
            },
            exists: true,
            name: uri.split("/").at(-1) ?? "",
            get parentDirectory() {
                return { list: () => [] };
            },
            uri,
        };
    };

    return { File } as never;
});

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

const Composer = () => {
    keep(useVoiceInput({ onText: addText }));

    return null;
};

describe(useVoiceInput, () => {
    const mounted: { root?: Root } = {};

    const mount = () => {
        act(() => {
            mounted.root?.render(createElement(Composer));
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
        native.deleted = [];
        native.prepare = undefined;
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
        expect(native.deleted).toStrictEqual(["file:///clip.m4a"]);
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
            expect(native.deleted).toStrictEqual([]);

            await settled(() => sending.calls[0]?.resolve(" seven minutes of words "));

            expect(texts).toStrictEqual([" seven minutes of words "]);
            expect(native.deleted).toStrictEqual([CLIP]);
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
            expect(native.deleted).toStrictEqual([CLIP]);
            expect(sending.calls).toStrictEqual([]);
        });

        it("stays on the phone when it does not get through, and the same one is sent again", async () => {
            await recordAndFinish();
            await settled(() => sending.calls[0]?.reject(new VoiceError("no answer", VOICE_NETWORK_CODE)));

            expect(hook.phase).toBe("failed");
            expect(hook.error).toContain("still on this phone");
            expect(native.deleted).toStrictEqual([]);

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
            expect(native.deleted).toStrictEqual([CLIP]);
        });

        it("is not kept for a person who may not use voice input", async () => {
            await recordAndFinish();
            await settled(() => sending.calls[0]?.reject(new VoiceError("Create an account to use voice input.", "FORBIDDEN")));

            expect(hook.phase).toBe("idle");
            expect(native.deleted).toStrictEqual([CLIP]);
        });

        it("leaves nothing when it is discarded while it runs, and the next press records", async () => {
            await record();
            await settled(() => hook.discard?.());

            expect(native.deleted).toStrictEqual([CLIP]);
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
            expect(native.deleted).toContain(CLIP);
        });

        it("is stopped on its way, and deleted, when the chat is left", async () => {
            await recordAndFinish();
            unmount();

            expect(sending.calls[0]?.signal.aborted).toBe(true);
            expect(native.deleted).toStrictEqual([CLIP]);
        });
    });
});
