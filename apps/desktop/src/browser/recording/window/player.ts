/**
 * The window that shows a recording. The pictures come from the main process and are drawn on a canvas, so nothing of a recorded page runs or loads here, and
 * the captions are set as text. Bundled as a classic script (`player.js`).
 */
import type { Recording } from "../store";
import type { Scene, Timeline } from "./timeline";
import { createTimeline } from "./timeline";
import { encodeVideo } from "./video";

const $ = <Kind extends HTMLElement>(id: string): Kind => {
    const element = document.querySelector<Kind>(`#${id}`);

    if (element === null) {
        throw new Error(`missing #${id}`);
    }

    return element;
};

const api = globalThis.neoreRecording;
const screen = $<HTMLCanvasElement>("screen");
const play = $<HTMLButtonElement>("play");
const save = $<HTMLButtonElement>("save");
const position = $<HTMLInputElement>("position");
const say = (text: string): void => {
    $("status").textContent = text;
};
const isStill = matchMedia("(prefers-reduced-motion: reduce)");

const POINTER = new Path2D("M0 0 L0 17 L4.5 13 L7.5 20 L10.5 18.7 L7.5 12 L13.5 12 Z");

/** Draws a scene into a canvas of any size: the picture whole, in the middle. */
const draw = (target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, room: { height: number; width: number }, picture: ImageBitmap, page: { width: number }, scene: Scene): void => {
    const scale = Math.min(room.width / picture.width, room.height / picture.height);
    const left = (room.width - picture.width * scale) / 2;
    const top = (room.height - picture.height * scale) / 2;

    target.setTransform(1, 0, 0, 1, 0, 0);
    // eslint-disable-next-line no-param-reassign -- how a canvas is drawn on
    target.fillStyle = "#000000";
    target.fillRect(0, 0, room.width, room.height);
    target.drawImage(picture, left, top, picture.width * scale, picture.height * scale);

    if (scene.pointer === undefined || page.width === 0) {
        return;
    }

    const dot = (picture.width * scale) / page.width;

    target.translate(left + scene.pointer.x * dot, top + scene.pointer.y * dot);

    if (scene.press !== undefined) {
        target.beginPath();
        target.arc(0, 0, 6 + 18 * scene.press, 0, 2 * Math.PI);
        // eslint-disable-next-line no-param-reassign -- as above
        target.fillStyle = `rgba(47, 123, 255, ${String(0.5 * (1 - scene.press))})`;
        target.fill();
    }

    // eslint-disable-next-line no-param-reassign -- as above
    target.fillStyle = "#000000";
    // eslint-disable-next-line no-param-reassign -- as above
    target.strokeStyle = "#ffffff";
    // eslint-disable-next-line no-param-reassign -- as above
    target.lineWidth = 1.5;
    // eslint-disable-next-line unicorn/no-array-fill-with-reference-type -- a canvas, not an array
    target.fill(POINTER);
    target.stroke(POINTER);
};

const readPictures = async (recording: Recording): Promise<ImageBitmap[]> =>
    await Promise.all(recording.steps.map(async (_step, index) => await createImageBitmap(new Blob([await api.picture(index)], { type: "image/jpeg" }))));

interface Player {
    pictures: ImageBitmap[];
    recording: Recording;
    timeline: Timeline;
}

const state = { frame: 0, isPlaying: false, last: 0, shown: "", time: 0 };

const show = ({ pictures, recording, timeline }: Player): void => {
    const scene = timeline.at(state.time);
    const picture = pictures[scene.index];
    const step = recording.steps[scene.index];
    const context = screen.getContext("2d");

    if (picture !== undefined && step !== undefined && context !== null) {
        draw(context, screen, picture, step, scene);
    }

    if (state.shown !== scene.caption) {
        state.shown = scene.caption;
        $("caption").textContent = scene.caption;
        screen.setAttribute("aria-label", `Step ${String(scene.index + 1)} of ${String(recording.steps.length)}`);
    }

    position.value = String(state.time);
    position.setAttribute("aria-valuetext", `${String(Math.round(state.time / 1000))} of ${String(Math.round(timeline.duration / 1000))} seconds`);
    play.textContent = state.isPlaying ? "Pause" : "Play";
};

const pause = (player: Player): void => {
    state.isPlaying = false;
    cancelAnimationFrame(state.frame);
    show(player);
};

const advance = (player: Player): void => {
    state.frame = requestAnimationFrame((now) => {
        state.time += now - state.last;
        state.last = now;

        if (state.time >= player.timeline.duration) {
            state.time = player.timeline.duration;
            pause(player);
        } else {
            show(player);
            advance(player);
        }
    });
};

const start = (player: Player): void => {
    if (state.time >= player.timeline.duration) {
        state.time = 0;
    }

    state.isPlaying = true;
    state.last = performance.now();
    show(player);
    advance(player);
};

const saveVideo = async ({ pictures, recording, timeline }: Player): Promise<void> => {
    save.disabled = true;

    try {
        const video = await encodeVideo({
            draw: (context, room, scene) => {
                const picture = pictures[scene.index];
                const step = recording.steps[scene.index];

                if (picture !== undefined && step !== undefined) {
                    draw(context, room, picture, step, scene);
                }
            },
            onProgress: (share) => say(`Making the video: ${String(Math.round(share * 100))} %`),
            picture: pictures[0],
            timeline,
        });

        say((await api.save(video)) ? "Saved." : "");
    } catch {
        say("The video could not be made.");
    } finally {
        save.disabled = false;
    }
};

const init = async (): Promise<void> => {
    const recording = await api.load();
    const player: Player = { pictures: await readPictures(recording), recording, timeline: createTimeline(recording.steps) };
    const { pictures, timeline } = player;

    $("title").textContent = `${recording.agent}, ${new Date(recording.at).toLocaleString()}`;
    screen.width = Math.max(1, ...pictures.map(({ width }) => width));
    screen.height = Math.max(1, ...pictures.map(({ height }) => height));
    position.max = String(timeline.duration);

    const jump = (direction: -1 | 1): void => {
        const { index } = timeline.at(state.time);

        state.time = timeline.starts[Math.min(timeline.starts.length - 1, Math.max(0, index + direction))] ?? 0;
        pause(player);
    };

    play.addEventListener("click", () => (state.isPlaying ? pause(player) : start(player)));
    $("previous").addEventListener("click", () => jump(-1));
    $("next").addEventListener("click", () => jump(1));
    position.addEventListener("input", () => {
        state.time = Number(position.value);
        pause(player);
    });
    save.addEventListener("click", () => saveVideo(player));
    show(player);

    if (!isStill.matches) {
        start(player);
    }
};

const begin = async (): Promise<void> => {
    try {
        await init();
    } catch {
        say("This recording could not be read.");
    }
};

// eslint-disable-next-line unicorn/prefer-top-level-await -- a classic script has none
begin();
