import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentTab } from "../agent/agent-browser";
import type { Picture } from "../agent/driver";
import type { RecorderDependencies } from "./recorder";
import { MAX_PICTURES, PAUSE_MS, Recorder } from "./recorder";

const PICTURE: Picture = { covers: [], height: 600, png: Buffer.from("png"), width: 800 };
const state = { isOn: true };
const keep = vi.fn<RecorderDependencies["keep"]>();
const log = vi.fn();
const develop = vi.fn(() => Buffer.from("covered"));
const picture = vi.fn<() => Promise<Picture | undefined>>();
const takeClick = vi.fn();

const tab = (id = "t1"): AgentTab => {
    return { driver: { picture, takeClick } as unknown as AgentTab["driver"], id, isAsking: () => false, isRefused: () => false, load: vi.fn(), url: () => "" };
};
const createRecorder = () => new Recorder({ develop, isOn: () => state.isOn, keep, log, now: Date.now, onKept: () => {} });
const moment = (over: object = {}) => {
    return { agent: "Ada", caption: "Opens https://a.example", profile: "agent-a1", tab: tab(), ...over };
};

beforeEach(() => {
    vi.useFakeTimers({ now: 1000 });
    state.isOn = true;
    keep.mockReset().mockResolvedValue("id");
    develop.mockClear();
    log.mockClear();
    picture.mockReset().mockResolvedValue(PICTURE);
    takeClick.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("recording what an agent does", () => {
    it("keeps each step with its developed picture, once the agent has done nothing for a while", async () => {
        const recorder = createRecorder();

        await recorder.note(moment());
        vi.advanceTimersByTime(500);
        takeClick.mockReturnValue({ x: 3, y: 4 });
        await recorder.note(moment({ caption: "Clicks the button “Buy”" }));
        expect(keep).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(PAUSE_MS);
        expect(keep).toHaveBeenCalledExactlyOnceWith(
            {
                agent: "Ada",
                at: 1000,
                profile: "agent-a1",
                steps: [
                    { at: 0, caption: "Opens https://a.example", height: 600, width: 800 },
                    { at: 500, caption: "Clicks the button “Buy”", click: { x: 3, y: 4 }, height: 600, width: 800 },
                ],
            },
            [Buffer.from("covered"), Buffer.from("covered")],
        );
    });

    it("looks at nothing while it is off, and keeps no picture that was made as it was switched off or could not be covered", async () => {
        const recorder = createRecorder();

        state.isOn = false;
        await recorder.note(moment());
        expect(picture).not.toHaveBeenCalled();

        state.isOn = true;
        picture.mockImplementationOnce(async () => {
            state.isOn = false;

            return await PICTURE;
        });
        await recorder.note(moment());
        state.isOn = true;
        picture.mockResolvedValueOnce(undefined);
        await recorder.note(moment());
        await recorder.endAll();
        expect(develop).not.toHaveBeenCalled();
        expect(keep).not.toHaveBeenCalled();
    });

    it("ends with its tab, with another agent in the tab, and before it grows too large", async () => {
        const recorder = createRecorder();

        await recorder.note(moment());
        await recorder.note(moment({ agent: "Bob", profile: "agent-b2" }));
        expect(keep.mock.calls.map(([{ agent }]) => agent)).toEqual(["Ada"]);
        await recorder.end("t1");
        expect(keep.mock.calls.map(([{ agent }]) => agent)).toEqual(["Ada", "Bob"]);

        for (let count = 0; count < MAX_PICTURES; count += 1) {
            // eslint-disable-next-line no-await-in-loop -- in order
            await recorder.note(moment());
        }

        expect(keep).toHaveBeenCalledTimes(3);
        expect(keep.mock.calls[2]?.[1]).toHaveLength(MAX_PICTURES);
    });

    it("keeps nothing of what is dropped, and says nothing of a page when it cannot be kept", async () => {
        const recorder = createRecorder();

        await recorder.note(moment());
        await recorder.note(moment({ profile: "agent-b2", tab: tab("t2") }));
        recorder.drop("agent-a1");
        keep.mockRejectedValueOnce(new Error("/secret/path"));
        await recorder.endAll();
        expect(keep.mock.calls.map(([{ profile }]) => profile)).toEqual(["agent-b2"]);
        expect(log).toHaveBeenCalledExactlyOnceWith("[browser] a recording could not be kept");
    });
});
