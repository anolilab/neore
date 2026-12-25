import { TransportError } from "@lunora/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HOST_WRITE_TIMEOUT_MS, sendToHost } from "./send-to-host";

describe("a write to the Git host", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it.each([
        ["a lost connection", new TransportError("no envelope"), "unconfirmed"],
        ["a server failure, which may come after the host acted", Object.assign(new Error("boom"), { code: "INTERNAL_SERVER_ERROR" }), "unconfirmed"],
        ["a refusal before any host call", Object.assign(new Error("no"), { code: "BAD_REQUEST" }), "host_error"],
    ])("sends once and tells what %s means", async (_name, error, status) => {
        const send = vi.fn(async (): Promise<{ status: string }> => {
            throw error;
        });

        await expect(sendToHost(send)).resolves.toStrictEqual({ status });
        expect(send).toHaveBeenCalledTimes(1);
    });

    it("counts a write with no answer as unconfirmed instead of waiting for ever", async () => {
        vi.useFakeTimers();

        const sent = sendToHost(
            async (signal) =>
                await new Promise<{ status: string }>((_resolve, reject) => {
                    signal.addEventListener("abort", () => reject(new Error("aborted")));
                }),
        );

        await vi.advanceTimersByTimeAsync(HOST_WRITE_TIMEOUT_MS);

        await expect(sent).resolves.toStrictEqual({ status: "unconfirmed" });
    });
});
