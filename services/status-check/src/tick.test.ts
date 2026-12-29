/** Whole minutes against a real D1 in workerd, with a stand-in for the network. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { StatusEnv } from "./checks";
import { USER_AGENT } from "./checks";
import { readStatus, tick } from "./tick";

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 30, 23, 50);
const SITE = "https://app.example";
const BACKEND = "https://backend.example";
const GATEWAY = "https://gateway.example";
const OUTSIDE = "https://github.com";
const LEAK = /example|500|secret/u;

/** Made anew for each test, but for the runtime and its database. */
const world = {} as {
    /** What each address answers; a missing one gives no answer at all. */
    answers: Record<string, () => Response>;
    db: D1Database;
    env: StatusEnv;
    runtime: Miniflare;
    waits: number[];
};

const healthy = (): Response => Response.json({ status: "ok" });
const service = (answer: () => Response) => ({ fetch: async () => answer() }) as unknown as Fetcher;

const io = {
    fetch: async (address: string, init: RequestInit): Promise<Response> => {
        const { origin } = new URL(address);

        expect(new Headers(init.headers).get("user-agent")).toBe(USER_AGENT);

        const answer = world.answers[origin];

        if (!answer) {
            throw new Error("no route to host");
        }

        return answer();
    },
    wait: async (ms: number): Promise<void> => {
        world.waits.push(ms);
    },
};

const minutes = async (from: number, to: number): Promise<void> => {
    for (let minute = from; minute < to; minute++) {
        await tick(world.env, START + minute * MINUTE, io);
    }
};

const status = async (minute: number) => await readStatus(world.db, START + minute * MINUTE);
const statesAt = async (minute: number): Promise<Record<string, string>> => {
    const { parts } = await status(minute);

    return Object.fromEntries(parts.map(({ id, state }) => [id, state]));
};

const down = (): Response => new Response("secret stack trace", { status: 500 });

beforeAll(async () => {
    world.runtime = new Miniflare(convertV4MiniflareOptions({ d1Databases: ["DB"], modules: true, script: "export default { fetch: () => new Response() }" }));
    world.db = (await world.runtime.getD1Database("DB")) as unknown as D1Database;

    const schema = readFileSync(join(import.meta.dirname, "../migrations/0001_status.sql"), "utf8").replaceAll(/^--.*$/gmu, "");

    await world.db.batch(
        schema
            .split(";")
            .filter((statement) => statement.trim() !== "")
            .map((statement) => world.db.prepare(statement)),
    );
});

afterAll(async () => {
    await world.runtime.dispose();
});

beforeEach(async () => {
    await world.db.batch(["part", "part_day", "run"].map((table) => world.db.prepare(`DELETE FROM ${table}`)));
    world.answers = { [BACKEND]: healthy, [GATEWAY]: healthy, [OUTSIDE]: healthy, [SITE]: healthy };
    world.waits = [];
    world.env = {
        BACKEND_URL: BACKEND,
        BROWSER_RENDERER: service(healthy),
        DB: world.db,
        DOCUMENT_PARSER: service(healthy),
        GATEWAY_URL: GATEWAY,
        KNOWLEDGE_INDEX: {
            query: async () => {
                return { count: 0, matches: [] };
            },
        } as unknown as Vectorize,
        SITE_URL: SITE,
    };
});

describe("a minute", () => {
    it("tells the page what works and what is down, and no address, code or error", async () => {
        world.env.DOCUMENT_PARSER = service(down);
        await minutes(0, 3);

        expect(await statesAt(3)).toEqual({ browsing: "works", chats: "works", documents: "down", knowledge: "works", models: "works", site: "works" });
        expect(JSON.stringify(await status(3))).not.toMatch(LEAK);
    });

    it("tries a failed check again before it believes it", async () => {
        const queue = [down];

        world.answers[SITE] = () => (queue.shift() ?? healthy)();
        await minutes(0, 3);

        expect(world.waits).toEqual([2000]);
        expect(await statesAt(3)).toMatchObject({ site: "works" });
    });

    it.each([
        ["a quarter of the models are out", { open: 2, total: 8 }, "slow"],
        ["fewer are", { open: 1, total: 8 }, "works"],
        ["all are", { open: 8, total: 8 }, "down"],
        ["too few are in use to tell", { open: 3, total: 3 }, "works"],
    ])("when %s", async (_name, models, state) => {
        world.answers[GATEWAY] = () => Response.json({ models });
        await minutes(0, 3);

        expect(await statesAt(3)).toMatchObject({ models: state });
    });

    it("says that the search is worse, not down, without its index", async () => {
        world.env.KNOWLEDGE_INDEX = {
            query: async () => {
                throw new Error("index");
            },
        } as unknown as Vectorize;
        await minutes(0, 3);

        expect(await statesAt(3)).toMatchObject({ knowledge: "slow" });
    });

    it("blames itself when it reaches nothing, not even the outside", async () => {
        await minutes(0, 3);
        world.answers = {};
        await minutes(3, 8);

        expect(await statesAt(8)).toMatchObject({ chats: "works", models: "works", site: "works" });
        expect(await statesAt(13)).toMatchObject({ chats: "unknown", models: "unknown", site: "unknown" });
    });

    it("blames Neore when only Neore does not answer", async () => {
        world.answers = { [OUTSIDE]: healthy };
        await minutes(0, 3);

        expect(await statesAt(3)).toMatchObject({ chats: "down", models: "down", site: "down" });
    });

    it("does not call our own rate limit an outage", async () => {
        world.answers[BACKEND] = () => new Response(null, { status: 429 });
        await minutes(0, 3);

        expect(await statesAt(3)).toMatchObject({ chats: "unknown" });
    });

    it("keeps nothing of a run that hung until the next one was done", async () => {
        const { promise: release, resolve: resume } = Promise.withResolvers<undefined>();
        const { promise: hanging, resolve: hangs } = Promise.withResolvers<undefined>();

        await minutes(0, 3);

        const late = tick(world.env, START + 3 * MINUTE, {
            ...io,
            fetch: async (address, init) => {
                hangs(undefined);
                await release;

                return await io.fetch(address, init);
            },
        });

        await hanging;
        await minutes(4, 5);

        const before = await status(5);

        resume(undefined);
        await late;

        expect(await status(5)).toEqual(before);
        expect(before.checkedAt).toBe(new Date(START + 4 * MINUTE).toISOString());
    });

    it("counts a minute that is delivered twice once, and splits the days at midnight UTC", async () => {
        await minutes(0, 12);
        await minutes(11, 12);

        const { parts } = await status(12);

        // The first two minutes had no state yet.
        expect(parts[0]?.days).toEqual([
            { checked: 8, day: "2026-12-30", down: 0, slow: 0 },
            { checked: 2, day: "2026-12-31", down: 0, slow: 0 },
        ]);
    });
});
