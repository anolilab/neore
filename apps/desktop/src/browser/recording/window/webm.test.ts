import { describe, expect, it } from "vitest";

import { writeWebm } from "./webm";

/** Reads the elements of a file back, as a player does: the ones that hold others by their id. */
const HOLDERS = new Set(["1a45dfa3", "1c53bb6b", "1f43b675", "1549a966", "1654ae6b", "18538067", "ae", "b7", "bb", "e0"]);

interface Read {
    at: number;
    data: Uint8Array;
    id: string;
    inside: Read[];
}

const read = (bytes: Uint8Array, offset = 0): Read[] => {
    const found: Read[] = [];
    let at = 0;

    while (at < bytes.length) {
        const start = at;
        const idLength = Math.clz32(bytes[at] ?? 0) - 23;
        const id = Buffer.from(bytes.subarray(at, at + idLength)).toString("hex");

        at += idLength;

        const sizeLength = Math.clz32(bytes[at] ?? 0) - 23;
        const size = Number(BigInt(`0x${Buffer.from(bytes.subarray(at, at + sizeLength)).toString("hex")}`) - 2n ** BigInt(7 * sizeLength));

        at += sizeLength;

        const data = bytes.subarray(at, at + size);

        found.push({ at: offset + start, data, id, inside: HOLDERS.has(id) ? read(data, offset + at) : [] });
        at += size;
    }

    return found;
};
const all = (list: Read[], id: string): Read[] => list.flatMap((entry) => [...(entry.id === id ? [entry] : []), ...all(entry.inside, id)]);
const numberOf = ({ data }: Read): number => data.reduce((sum, byte) => sum * 256 + byte, 0);

const FRAMES = [
    { data: new Uint8Array([1, 2]), isKey: true, time: 0 },
    { data: new Uint8Array([3]), isKey: false, time: 700 },
    { data: new Uint8Array(300).fill(4), isKey: true, time: 5000 },
];

describe("a video file of our own making", () => {
    it("says its size and length, and holds the frames with their times from key frame to key frame", () => {
        const file = read(writeWebm({ duration: 8700, frames: FRAMES, height: 644, width: 800 }));

        expect(file.map(({ id }) => id)).toEqual(["1a45dfa3", "18538067"]);
        expect(all(file, "b0").map((entry) => numberOf(entry))).toEqual([800]);
        expect(all(file, "ba").map((entry) => numberOf(entry))).toEqual([644]);

        const [duration] = all(file, "4489");

        expect(new DataView(Uint8Array.from(duration?.data ?? []).buffer).getFloat64(0)).toBe(8700);

        const clusters = all(file, "1f43b675").map(({ inside }) => {
            return { blocks: inside.slice(1).map(({ data }) => [...data.subarray(0, 4), data.length - 4]), time: numberOf(inside[0] as Read) };
        });

        expect(clusters).toEqual([
            {
                blocks: [
                    [0x81, 0, 0, 0x80, 2],
                    [0x81, 2, 188, 0, 1],
                ],
                time: 0,
            },
            { blocks: [[0x81, 0, 0, 0x80, 300]], time: 5000 },
        ]);
    });

    it("has an index that points at each cluster, counted from where the segment's content begins", () => {
        const file = read(writeWebm({ duration: 8700, frames: FRAMES, height: 2, width: 2 }));
        const [, segment] = file;
        const content = (segment?.at ?? 0) + 4 + 8;

        expect(all(file, "f1").map((entry) => numberOf(entry) + content)).toEqual(all(file, "1f43b675").map(({ at }) => at));
        expect(all(file, "b3").map((entry) => numberOf(entry))).toEqual([0, 5000]);
    });

    it("refuses frames a block could not count the time of", () => {
        expect(() => writeWebm({ duration: 1, frames: [FRAMES[0] as (typeof FRAMES)[0], { data: new Uint8Array(1), isKey: false, time: 40_000 }], height: 2, width: 2 })).toThrow(RangeError);
    });
});
