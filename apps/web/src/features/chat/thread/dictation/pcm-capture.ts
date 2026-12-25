/** The microphone as mono Float32 frames of about 100 ms, for whatever reads them: realtime dictation, a voice note, or both. */

import { TARGET_SAMPLE_RATE } from "./pcm";

const WORKLET_URL = "/audio/pcm-capture-worklet.js";

export interface PcmCapture {
    /** Stops the frames and releases the microphone and the audio context. */
    stop: () => void;
}

export interface PcmCaptureOptions {
    /**
     * Created by the caller inside the user gesture (click / shortcut): one created after an `await` starts suspended under
     * autoplay policy and would capture silence. The capture owns it from here on.
     */
    audioContext: AudioContext;
    /** The microphone went away by itself: unplugged, or its permission taken back. */
    onEnded?: () => void;
    onFrame: (samples: Float32Array, sampleRate: number) => void;
}

/** Asks for the microphone and starts the frames. Throws what `getUserMedia` throws, with everything released. */
export const startPcmCapture = async ({ audioContext, onEnded, onFrame }: PcmCaptureOptions): Promise<PcmCapture> => {
    let stream: MediaStream | undefined;

    try {
        stream = await navigator.mediaDevices.getUserMedia({
            audio: { autoGainControl: true, channelCount: 1, echoCancellation: true, noiseSuppression: true },
        });

        if (audioContext.sampleRate < TARGET_SAMPLE_RATE) {
            throw new Error(`Audio device sample rate ${audioContext.sampleRate} Hz is below ${TARGET_SAMPLE_RATE} Hz`);
        }

        await audioContext.resume();
        await audioContext.audioWorklet.addModule(WORKLET_URL);
    } catch (error) {
        const tracks = stream?.getTracks() ?? [];

        for (const track of tracks) {
            track.stop();
        }

        void audioContext.close().catch(() => undefined);

        throw error;
    }

    const tracks = stream.getTracks();
    const source = audioContext.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(audioContext, "pcm-capture");
    // A worklet that reaches no destination is not guaranteed to be pulled, so
    // route it through a muted gain node rather than leaving it dangling.
    const sink = audioContext.createGain();

    sink.gain.value = 0;
    source.connect(worklet);
    worklet.connect(sink);
    sink.connect(audioContext.destination);

    const onMessage = (event: MessageEvent<Float32Array>): void => onFrame(event.data, audioContext.sampleRate);

    // addEventListener (unlike onmessage) does not start a MessagePort on its own.
    worklet.port.addEventListener("message", onMessage);
    worklet.port.start();

    if (onEnded) {
        // Not fired by `track.stop()`, so a stop of our own is no surprise end.
        for (const track of tracks) {
            track.addEventListener("ended", onEnded);
        }
    }

    let stopped = false;

    return {
        stop: () => {
            if (stopped) {
                return;
            }

            stopped = true;
            worklet.port.removeEventListener("message", onMessage);
            worklet.port.close();

            for (const track of tracks) {
                track.stop();
            }

            source.disconnect();
            worklet.disconnect();
            sink.disconnect();
            void audioContext.close().catch(() => undefined);
        },
    };
};
