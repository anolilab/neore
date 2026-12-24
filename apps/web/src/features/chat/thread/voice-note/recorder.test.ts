/** Recording with a stand-in microphone: the frames the capture worklet would post are posted by the test. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startVoiceRecorder } from "./recorder";
import { createVoiceNoteSession } from "./voice-note-session";

const { fetchScribeToken, startWebSpeech } = vi.hoisted(() => {
    return { fetchScribeToken: vi.fn<() => Promise<string | null>>(async () => null), startWebSpeech: vi.fn() };
});

vi.mock("../dictation/elevenlabs-scribe", async (importOriginal) => {
    return { ...(await importOriginal<object>()), fetchScribeToken };
});
vi.mock("@/features/chat/voice-mode/listen", async (importOriginal) => {
    return { ...(await importOriginal<object>()), startWebSpeech };
});

const RATE = 48_000;
const FRAME = 4800;

const microphone = { post: (_samples: Float32Array): void => {} };
const track = { addEventListener: vi.fn(), stop: vi.fn() };
const getUserMedia = vi.fn<() => Promise<unknown>>();

function createWorkletNode() {
    return {
        connect: vi.fn(),
        disconnect: vi.fn(),
        port: {
            addEventListener: (_type: string, listener: (event: { data: Float32Array }) => void) => {
                microphone.post = (data) => listener({ data });
            },
            close: vi.fn(),
            removeEventListener: () => {
                microphone.post = () => {};
            },
            start: vi.fn(),
        },
    };
}

const node = () => {
    return { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } };
};

const createAudioContext = () =>
    ({
        audioWorklet: { addModule: vi.fn(async () => undefined) },
        close: vi.fn(async () => undefined),
        createGain: node,
        createMediaStreamSource: node,
        destination: {},
        resume: vi.fn(async () => undefined),
        sampleRate: RATE,
    }) as unknown as AudioContext;

const speak = (seconds: number, loudness = 0.5): void => {
    for (let frame = 0; frame < seconds * 10; frame += 1) {
        microphone.post(new Float32Array(FRAME).fill(loudness));
    }
};

/** Every transcription socket opened, newest last. */
const sockets: FakeSocket[] = [];

/** A transcription socket the test answers. */
class FakeSocket extends EventTarget {
    public static readonly CLOSED = 3;

    public static readonly CONNECTING = 0;

    public static readonly OPEN = 1;

    public readyState = FakeSocket.CONNECTING;

    public readonly sent: { audio_base_64: string; commit: boolean }[] = [];

    public constructor() {
        super();
        sockets.push(this);
    }

    public close(): void {
        this.readyState = FakeSocket.CLOSED;
    }

    public open(): void {
        this.readyState = FakeSocket.OPEN;
        this.dispatchEvent(new Event("open"));
    }

    public send(data: string): void {
        this.sent.push(JSON.parse(data) as { audio_base_64: string; commit: boolean });
    }

    public tell(message: object): void {
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
    }
}

const socket = (): FakeSocket => {
    const last = sockets.at(-1);

    if (!last) {
        throw new Error("No socket is open");
    }

    return last;
};

const start = async () => {
    const onProgress = vi.fn();
    const onStopped = vi.fn();
    const audioContext = createAudioContext();
    const recorder = await startVoiceRecorder({ audioContext, onProgress, onStopped });

    return { audioContext, onProgress, onStopped, recorder };
};

beforeEach(() => {
    vi.stubGlobal("AudioWorkletNode", createWorkletNode);
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("matchMedia", () => {
        return { matches: false };
    });
    getUserMedia.mockReset().mockResolvedValue({ getTracks: () => [track] });
    fetchScribeToken.mockReset().mockResolvedValue(null);
    startWebSpeech.mockReset();
    track.stop.mockClear();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
});

afterEach(() => {
    vi.unstubAllGlobals();
    sockets.length = 0;
    delete (navigator as { mediaDevices?: unknown }).mediaDevices;
});

describe(startVoiceRecorder, () => {
    it("writes a 16 kHz mono WAV of what was said, and releases the microphone", async () => {
        const { audioContext, onProgress, recorder } = await start();

        speak(2);

        const note = await recorder.finish();

        expect(note?.file.type).toBe("audio/wav");
        expect(note?.file.size).toBe(44 + 2 * 32_000);
        expect(onProgress).toHaveBeenLastCalledWith(expect.closeTo(0.9, 1), 2);
        expect(track.stop).toHaveBeenCalled();
        expect(audioContext.close).toHaveBeenCalled();
    });

    it("stops at the longest note, exactly, and says so once", async () => {
        const { onStopped, recorder } = await start();

        speak(125);

        expect(onStopped).toHaveBeenCalledExactlyOnceWith("limit");

        const note = await recorder.finish();

        expect(note?.file.size).toBe(44 + 120 * 32_000);
    });

    it("keeps nothing of a slip of the finger", async () => {
        const { recorder } = await start();

        speak(0.2);

        await expect(recorder.finish()).resolves.toBeUndefined();
    });

    it("sends the transcription everything said, from before its socket opened too, and waits for the last words", async () => {
        fetchScribeToken.mockResolvedValue("token");

        const { recorder } = await start();

        speak(1);
        await vi.waitFor(() => expect(socket().readyState).toBe(FakeSocket.CONNECTING));
        speak(1);

        const finished = recorder.finish();

        await Promise.resolve();
        socket().open();
        await vi.waitFor(() => expect(socket().sent.at(-1)?.commit).toBe(true));

        expect(socket().sent.filter((chunk) => !chunk.commit)).toHaveLength(20);

        socket().tell({ message_type: "committed_transcript", text: "Move the review to Thursday." });

        await expect(finished).resolves.toMatchObject({ isCut: false, text: "Move the review to Thursday." });
    });

    it("waits past the commit of an earlier pause for the end of what was said", async () => {
        fetchScribeToken.mockResolvedValue("token");

        const { recorder } = await start();

        speak(1);
        await vi.waitFor(() => expect(socket().readyState).toBe(FakeSocket.CONNECTING));
        socket().open();

        const finished = recorder.finish();

        await vi.waitFor(() => expect(socket().sent.at(-1)?.commit).toBe(true));
        socket().tell({ message_type: "committed_transcript", text: "First sentence." });
        socket().tell({ message_type: "partial_transcript", text: "Second" });
        socket().tell({ message_type: "committed_transcript", text: "Second sentence." });

        await expect(finished).resolves.toMatchObject({ isCut: false, text: "First sentence. Second sentence." });
    });

    it("is complete when the server finds nothing left to write down after the last commit", async () => {
        fetchScribeToken.mockResolvedValue("token");

        const { recorder } = await start();

        speak(1);
        await vi.waitFor(() => expect(socket().readyState).toBe(FakeSocket.CONNECTING));
        socket().open();
        socket().tell({ message_type: "committed_transcript", text: "Move the review." });

        const finished = recorder.finish();

        await vi.waitFor(() => expect(socket().sent.at(-1)?.commit).toBe(true));
        socket().tell({ error: "too little audio", message_type: "commit_throttled" });

        await expect(finished).resolves.toMatchObject({ isCut: false, text: "Move the review." });
    });

    it("says words may be missing when the connection drops before the last ones", async () => {
        fetchScribeToken.mockResolvedValue("token");

        const { recorder } = await start();

        speak(1);
        await vi.waitFor(() => expect(socket().readyState).toBe(FakeSocket.CONNECTING));
        socket().open();
        socket().tell({ message_type: "committed_transcript", text: "Move the" });

        const finished = recorder.finish();

        await vi.waitFor(() => expect(socket().sent.at(-1)?.commit).toBe(true));
        socket().dispatchEvent(new Event("error"));

        await expect(finished).resolves.toMatchObject({ isCut: true, text: "Move the" });
    });

    it("keeps the recording when the transcription breaks off, and says words may be missing", async () => {
        fetchScribeToken.mockResolvedValue("token");

        const { recorder } = await start();

        speak(1);
        await vi.waitFor(() => expect(fetchScribeToken).toHaveBeenCalled());
        await Promise.resolve();
        socket().open();
        socket().tell({ message_type: "committed_transcript", text: "Move the" });
        socket().tell({ error: "quota", message_type: "quota_exceeded" });
        speak(1);

        const note = await recorder.finish();

        expect(note).toMatchObject({ isCut: true, text: "Move the" });
        expect(note?.file.size).toBe(44 + 2 * 32_000);
    });

    it("leaves the browser's own recognition off on a touch device, where it can silence the recording", async () => {
        vi.stubGlobal("SpeechRecognition", vi.fn());
        startWebSpeech.mockImplementation((callbacks: { onCommitted: (text: string) => void }) => {
            const ending = Promise.resolve();

            return {
                // The last words arrive after the stop, before the end.
                ended: ending.then(() => callbacks.onCommitted("the last words")),
                stop: async () => {},
            };
        });

        const desktop = await start();

        speak(1);

        await expect(desktop.recorder.finish()).resolves.toMatchObject({ isCut: false, text: "the last words" });
        expect(startWebSpeech).toHaveBeenCalledOnce();

        vi.stubGlobal("matchMedia", () => {
            return { matches: true };
        });

        const phone = await start();

        speak(1);

        await expect(phone.recorder.finish()).resolves.toMatchObject({ isCut: false, text: "" });
        expect(startWebSpeech).toHaveBeenCalledOnce();
    });
});

describe(createVoiceNoteSession, () => {
    it("says why there is no recording, and costs no transcription", async () => {
        const reasons = { NotAllowedError: "denied", NotFoundError: "missing", NotReadableError: "busy", OtherError: "other" };

        for (const [name, failure] of Object.entries(reasons)) {
            getUserMedia.mockRejectedValueOnce(new DOMException("no", name));

            const session = createVoiceNoteSession({ audioContext: createAudioContext(), onRecorded: vi.fn() });

            await vi.waitFor(() => expect(session.getState()).toMatchObject({ failure, phase: "failed" }));
        }

        expect(fetchScribeToken).not.toHaveBeenCalled();
    });

    it("does not leave the microphone open when it is cancelled while the browser asks", async () => {
        const asked: ((stream: unknown) => void)[] = [];

        getUserMedia.mockImplementation(
            async () =>
                await new Promise((resolve) => {
                    asked.push(resolve);
                }),
        );

        const onRecorded = vi.fn();
        const session = createVoiceNoteSession({ audioContext: createAudioContext(), onRecorded });

        session.cancel();
        asked[0]?.({ getTracks: () => [track] });

        await vi.waitFor(() => expect(track.stop).toHaveBeenCalled());
        expect(onRecorded).not.toHaveBeenCalled();
    });

    it("hands the note over once at the limit, though Stop is pressed as well", async () => {
        const onRecorded = vi.fn();
        const session = createVoiceNoteSession({ audioContext: createAudioContext(), onRecorded });

        await vi.waitFor(() => expect(session.getState().phase).toBe("recording"));
        speak(121);
        session.finish();

        await vi.waitFor(() => expect(onRecorded).toHaveBeenCalled());
        expect(onRecorded).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ file: expect.any(File) }), "limit");
    });

    it("drops a note cancelled while its transcript is finished", async () => {
        fetchScribeToken.mockResolvedValue("token");

        const onRecorded = vi.fn();
        const session = createVoiceNoteSession({ audioContext: createAudioContext(), onRecorded });

        await vi.waitFor(() => expect(session.getState().phase).toBe("recording"));
        speak(1);
        session.finish();
        await vi.waitFor(() => expect(session.getState().phase).toBe("finishing"));
        session.cancel();
        socket().open();
        socket().tell({ message_type: "committed_transcript", text: "dropped" });
        await new Promise((resolve) => {
            setTimeout(resolve, 0);
        });

        expect(onRecorded).not.toHaveBeenCalled();
    });
});
