import { OWNER_RUN_CODE } from "@neore/backend/chat/owner-guard-codes";
import { describe, expect, it, vi } from "vitest";

import type { StopClient } from "./stop-reply";
import { createStopController, STOP_FAILED_MESSAGE, STOP_OWNER_RUN_MESSAGE, stopReply } from "./stop-reply";

const RUN = { messageId: "m1", threadId: "t1" };

const clientOf = (mutation: (...args: unknown[]) => Promise<unknown>): { client: StopClient; mutation: ReturnType<typeof vi.fn> } => {
    const spy = vi.fn(mutation);

    return { client: { mutation: spy } as unknown as StopClient, mutation: spy };
};

/** A promise that settles when the test says so. */
const deferred = <T>() => {
    let settle!: (value: T) => void;
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the extension's TypeScript lib target predates it
    const promise = new Promise<T>((resolve) => {
        settle = resolve;
    });

    return { promise, resolve: settle };
};

describe(stopReply, () => {
    it("stops the run named by the ids, online only", async () => {
        const { client, mutation } = clientOf(async () => {
            return { aborted: true };
        });

        await expect(stopReply(client, RUN)).resolves.toStrictEqual({ ok: true });
        expect(mutation).toHaveBeenCalledTimes(1);
        expect(mutation.mock.calls[0]?.[1]).toStrictEqual({ messageId: "m1", threadId: "t1" });
        expect(mutation.mock.calls[0]?.[2]).toStrictEqual({ onlineOnly: true });
    });

    it("counts a reply that had already ended as stopped", async () => {
        const { client } = clientOf(async () => {
            return { aborted: false };
        });

        await expect(stopReply(client, RUN)).resolves.toStrictEqual({ ok: true });
    });

    it("says so when the stop fails", async () => {
        const { client } = clientOf(async () => {
            throw new Error("offline");
        });

        await expect(stopReply(client, RUN)).resolves.toStrictEqual({ message: STOP_FAILED_MESSAGE, ok: false });
    });

    it("says whose reply it is when the owner's run is refused", async () => {
        const { client } = clientOf(async () => {
            throw Object.assign(new Error("refused"), { data: { code: OWNER_RUN_CODE } });
        });

        await expect(stopReply(client, RUN)).resolves.toStrictEqual({ message: STOP_OWNER_RUN_MESSAGE, ok: false });
    });
});

describe(createStopController, () => {
    const setup = (mutation: (...args: unknown[]) => Promise<unknown>) => {
        const { client, mutation: spy } = clientOf(mutation);
        const stopping: boolean[] = [];
        const failures: string[] = [];
        const controller = createStopController({
            client,
            onFailed: (message) => {
                failures.push(message);
            },
            onStopping: (value) => {
                stopping.push(value);
            },
        });

        return { controller, failures, spy, stopping };
    };

    it("stops once, however often the button is pressed while the stop is out", async () => {
        const answer = deferred<{ aborted: boolean }>();
        const { controller, spy, stopping } = setup(async () => await answer.promise);

        controller.beginSend();
        await controller.setRun(RUN);

        const first = controller.press();
        const second = controller.press();
        const third = controller.press();

        answer.resolve({ aborted: true });
        await Promise.all([first, second, third]);

        expect(spy).toHaveBeenCalledTimes(1);
        expect(stopping).toStrictEqual([true, false]);
    });

    it("keeps the reply running after a failed stop, and the next press tries again", async () => {
        let calls = 0;
        const { controller, failures, spy } = setup(async () => {
            calls += 1;

            if (calls === 1) {
                throw new Error("offline");
            }

            return { aborted: true };
        });

        controller.beginSend();
        await controller.setRun(RUN);
        await controller.press();

        expect(failures).toStrictEqual([STOP_FAILED_MESSAGE]);

        await controller.press();

        expect(spy).toHaveBeenCalledTimes(2);
        expect(failures).toHaveLength(1);
    });

    it("waits for the ids when pressed between Send and the first answer, then stops that run", async () => {
        const { controller, spy, stopping } = setup(async () => {
            return { aborted: true };
        });

        controller.beginSend();
        await controller.press();
        await controller.press();

        expect(spy).not.toHaveBeenCalled();
        expect(stopping).toStrictEqual([true]);

        await controller.setRun(RUN);

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0]?.[1]).toStrictEqual({ messageId: "m1", threadId: "t1" });
        expect(stopping).toStrictEqual([true, true, false]);
    });

    it("drops a waiting press when the send fails or names no run", async () => {
        const { controller, spy, stopping } = setup(async () => {
            return { aborted: true };
        });

        controller.beginSend();
        await controller.press();
        controller.failSend();

        controller.beginSend();
        await controller.press();
        await controller.setRun(null);

        expect(spy).not.toHaveBeenCalled();
        expect(stopping).toStrictEqual([true, false, true, false]);
    });

    it("does nothing when no reply runs", async () => {
        const { controller, spy } = setup(async () => {
            return { aborted: true };
        });

        await controller.press();
        controller.beginSend();
        await controller.setRun(RUN);
        controller.endRun();
        await controller.press();

        expect(spy).not.toHaveBeenCalled();
    });
});
