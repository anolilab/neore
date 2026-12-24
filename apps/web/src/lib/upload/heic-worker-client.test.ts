import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { heicToJpegInWorker } from "./heic-worker-client";

vi.mock("./heic-decode", () => {
    return { assertHeicDecodable: vi.fn(async () => undefined) };
});

/** Each worker the client started, with what it was sent; a test answers for it. */
const workers: { listeners: Record<string, (event: unknown) => void>; request?: { file: File }; terminated: boolean }[] = [];

class FakeWorker {
    private readonly state = { listeners: {} as Record<string, (event: unknown) => void>, terminated: false } as (typeof workers)[number];

    public constructor() {
        workers.push(this.state);
    }

    public addEventListener(type: string, listener: (event: unknown) => void): void {
        this.state.listeners[type] = listener;
    }

    public postMessage(request: { file: File }): void {
        this.state.request = request;
    }

    public terminate(): void {
        this.state.terminated = true;
    }
}

const photo = (name: string): File => new File(["heic"], name, { type: "image/heic" });

describe("heicToJpegInWorker", () => {
    beforeEach(() => {
        workers.length = 0;
        vi.stubGlobal("Worker", FakeWorker);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("converts one photo at a time, and ends each worker, also after one that failed", async () => {
        const first = heicToJpegInWorker(photo("a.heic"), 0.9);
        const second = heicToJpegInWorker(photo("b.heic"), 0.9);

        await vi.waitFor(() => expect(workers).toHaveLength(1));
        expect(workers[0]?.request?.file.name).toBe("a.heic");

        workers[0]?.listeners["message"]?.({ data: { error: "The photo could not be decoded." } });
        await expect(first).rejects.toThrow("could not be decoded");
        expect(workers[0]?.terminated).toBe(true);

        await vi.waitFor(() => expect(workers).toHaveLength(2));

        const jpeg = new Blob(["jpeg"], { type: "image/jpeg" });

        workers[1]?.listeners["message"]?.({ data: { jpeg } });
        await expect(second).resolves.toBe(jpeg);
        expect(workers[1]?.terminated).toBe(true);
    });

    it("says so when the decoder cannot be loaded", async () => {
        const converting = heicToJpegInWorker(photo("a.heic"), 0.9);

        await vi.waitFor(() => expect(workers).toHaveLength(1));
        workers[0]?.listeners["error"]?.({ message: "" });

        await expect(converting).rejects.toThrow("could not start");
    });
});
