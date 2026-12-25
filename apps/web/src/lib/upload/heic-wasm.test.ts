// @vitest-environment node
import { describe, expect, it } from "vitest";

import { decodeHeicPixels } from "./heic-wasm";

/** A 96 x 64 photo, red on the left and blue on the right, written by macOS. */
const PHOTO = Uint8Array.from(
    Buffer.from(
        "AAAAJGZ0eXBoZWljAAAAAG1pZjFNaVBybWlhZk1pSEJoZWljAAABhW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAOVpcHJwAAAAxGlwY28AAAATY29scm5jbHgAAgACAAaAAAAADGNsbGkAywBAAAAAFGlzcGUAAAAAAAAAYAAAAEAAAAAJaXJvdAAAAAAQcGl4aQAAAAADCAgIAAAAcGh2Y0MBA3AAAACwAAAAAAAe8AD8/fj4AAALA6AAAQAXQAEMAf//A3AAAAMAsAAAAwAAAwAecCShAAEAIkIBAQNwAAADALAAAAMAAAMAHqAUIEHBD4h7kWVTcCAgYAiiAAEACUQBwGFyyERTZAAAABlpcG1hAAAAAAAAAAEAAQaBAgMFhoQAAAAeaWxvYwAAAABEAAABAAEAAAABAAABuQAAAD4AAAABbWRhdAAAAAAAAABOAAAAOigBr6NZRoF8//z2b//0l+y/BmJM5iTz/qBF96dD/8bj//64Q2lBP/5Pj//0wf97TTP0CxEMo7HAMYA=",
        "base64",
    ),
);

describe("decodeHeicPixels", () => {
    it("reads a HEIC photo's pixels", async () => {
        const { data, height, width } = await decodeHeicPixels(PHOTO, 10_000);
        const [red, , blue] = data;
        const lastOfRow = (width - 1) * 4;

        expect([width, height]).toEqual([96, 64]);
        expect(red).toBeGreaterThan(200);
        expect(blue).toBeLessThan(60);
        expect(data[lastOfRow]).toBeLessThan(60);
        expect(data[lastOfRow + 2]).toBeGreaterThan(200);
    });

    it("refuses a photo with too many pixels, and a file that is no photo", async () => {
        await expect(decodeHeicPixels(PHOTO, 96)).rejects.toThrow("too large");
        await expect(decodeHeicPixels(new TextEncoder().encode("not a photo at all"), 10_000)).rejects.toThrow("could not be read");
    });
});
