/** Makes a video file of a recording, faster than it plays: Chromium's own encoder, and our own file around it. */
import type { Scene, Timeline } from "./timeline";
import type { EncodedFrame } from "./webm";
import { writeWebm } from "./webm";

/** Fifteen pictures a second while something moves, and one a second while nothing does. */
const FRAME_MS = 66;
const STILL_MS = 1000;
/** A player that jumps has to begin somewhere near. */
const KEY_MS = 5000;
const MAX_QUEUED = 8;
const CAPTION_HEIGHT = 44;
const BITS_PER_SECOND = 2_500_000;

type Room = { height: number; width: number };

interface VideoOptions {
    draw: (context: OffscreenCanvasRenderingContext2D, room: Room, scene: Scene) => void;
    onProgress: (share: number) => void;
    picture: ImageBitmap | undefined;
    timeline: Timeline;
}

/** The encoder takes even sizes only. */
const even = (value: number): number => Math.max(2, Math.ceil(value / 2) * 2);

/** The times a picture is drawn for: whenever the scene changed, and now and then when it did not. */
export const frameTimes = ({ at, duration }: Timeline): number[] => {
    const times: number[] = [];
    let last = "";
    let lastTime = -Infinity;

    for (let time = 0; time < duration; time += FRAME_MS) {
        const scene = JSON.stringify(at(time));

        if (scene !== last || time - lastTime >= STILL_MS) {
            times.push(time);
            last = scene;
            lastTime = time;
        }
    }

    return times;
};

const writeCaption = (context: OffscreenCanvasRenderingContext2D, { height, width }: Room, caption: string): void => {
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.fillStyle = "#1a1a1a";
    context.fillRect(0, height - CAPTION_HEIGHT, width, CAPTION_HEIGHT);
    context.fillStyle = "#ffffff";
    context.font = "18px system-ui, sans-serif";
    context.textBaseline = "middle";
    context.fillText(caption, 14, height - CAPTION_HEIGHT / 2, width - 28);
};

export const encodeVideo = async ({ draw, onProgress, picture, timeline }: VideoOptions): Promise<Uint8Array<ArrayBuffer>> => {
    if (picture === undefined) {
        throw new Error("nothing was recorded");
    }

    const room = { height: even(picture.height), width: even(picture.width) };
    const size = { height: room.height + CAPTION_HEIGHT, width: room.width };
    const canvas = new OffscreenCanvas(size.width, size.height);
    const context = canvas.getContext("2d");

    if (context === null) {
        throw new Error("nothing to draw on");
    }

    const frames: EncodedFrame[] = [];
    const failure: { error?: DOMException } = {};
    const encoder = new VideoEncoder({
        error: (error) => {
            failure.error = error;
        },
        output: (chunk) => {
            const data = new Uint8Array(chunk.byteLength);

            chunk.copyTo(data);
            frames.push({ data, isKey: chunk.type === "key", time: Math.round(chunk.timestamp / 1000) });
        },
    });

    encoder.configure({ bitrate: BITS_PER_SECOND, codec: "vp8", ...size });

    try {
        let keyAt = -Infinity;

        for (const time of frameTimes(timeline)) {
            const scene = timeline.at(time);

            draw(context, room, scene);
            writeCaption(context, size, scene.caption);

            const frame = new VideoFrame(canvas, { timestamp: time * 1000 });
            const isKey = time - keyAt >= KEY_MS;

            keyAt = isKey ? time : keyAt;
            encoder.encode(frame, { keyFrame: isKey });
            frame.close();
            onProgress(time / timeline.duration);

            while (encoder.encodeQueueSize > MAX_QUEUED && failure.error === undefined) {
                // eslint-disable-next-line no-await-in-loop -- waits for the encoder
                await new Promise((resolve) => {
                    encoder.addEventListener("dequeue", resolve, { once: true });
                });
            }

            if (failure.error !== undefined) {
                throw failure.error;
            }
        }

        await encoder.flush();
    } finally {
        if (encoder.state !== "closed") {
            encoder.close();
        }
    }

    return writeWebm({ duration: timeline.duration, frames, ...size });
};
