import { describe, expect, it, vi } from "vitest";

import { createAgentStarts } from "./agent-starts";

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-crypto"), () => ({ randomUUID: () => "unused" } as never));

const refusal = (message: string) => Object.assign(new Error(message), { code: "BAD_REQUEST" });

const setup = () => {
    let made = 0;
    const starts = createAgentStarts(() => {
        made += 1;

        return `id-${String(made)}`;
    });
    const ids: string[] = [];
    const press = async (answer: () => Promise<string>, key = "mac:claude") =>
        await starts.run(key, async (clientId) => {
            ids.push(clientId);

            return await answer();
        });

    return { ids, press, starts };
};

const lost = async (): Promise<string> => {
    throw new TypeError("Network request failed");
};
const refused = async (): Promise<string> => {
    throw refusal("That computer is not online.");
};
const started = async (): Promise<string> => "t1";

describe(createAgentStarts, () => {
    it("keeps the id of a start whose answer was lost, through a refusal of a later try, until one is answered", async () => {
        const { ids, press } = setup();

        await expect(press(lost)).resolves.toMatchObject({ isUnconfirmed: true, kind: "failed" });
        await expect(press(refused)).resolves.toMatchObject({ isUnconfirmed: true, kind: "failed" });
        await expect(press(started)).resolves.toStrictEqual({ kind: "answered", value: "t1" });
        await press(started);

        expect(ids).toStrictEqual(["id-1", "id-1", "id-1", "id-2"]);
    });

    it("takes a new id after a start the server refused at once", async () => {
        const { ids, press } = setup();

        await expect(press(refused)).resolves.toMatchObject({ isUnconfirmed: false });
        await press(started);

        expect(ids).toStrictEqual(["id-1", "id-2"]);
    });

    it("lets one start out at a time, of any choice", async () => {
        const { ids, press, starts } = setup();
        const { promise, resolve } = Promise.withResolvers<string>();
        const first = press(async () => await promise);

        expect(starts.startingKey()).toBe("mac:claude");
        await expect(press(started, "mac:codex")).resolves.toBeUndefined();

        resolve("t1");
        await first;

        expect(ids).toStrictEqual(["id-1"]);
        expect(starts.startingKey()).toBeUndefined();
    });

    it("carries nothing over a sign-out, not even a start still out", async () => {
        const { ids, press, starts } = setup();
        const { promise, reject } = Promise.withResolvers<string>();
        const first = press(async () => await promise);

        starts.clear();
        reject(new TypeError("Network request failed"));
        await first;
        await press(started);

        expect(ids).toStrictEqual(["id-1", "id-2"]);
    });
});
