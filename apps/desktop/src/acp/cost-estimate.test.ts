import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentPrices } from "./agent-prices";
import type { TurnTokens } from "./cost-estimate";
import { CostEstimates, turnTokensOf } from "./cost-estimate";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-30T12:00:00Z");
const RATES = { cacheRead: 0.5, cacheWrite: 6.25, input: 5, output: 30 };
const TURN: TurnTokens = { cacheRead: 100_000, cacheWrite: 10_000, input: 2000, model: "gpt-a", output: 1000 };
/** 2,000 at 5, 100,000 at 0.5, 10,000 at 6.25 and 1,000 at 30 dollars per million. */
const TURN_DOLLARS = 0.1525;
const CODEX = { agentKey: "codex", loaded: false, nativeSessionId: "s-1" };

let folder: string;

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "cost-estimate-"));
});

afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

const estimatesWith = (rates: Record<string, typeof RATES>): CostEstimates =>
    new CostEstimates({ file: path.join(folder, "estimates.json"), log: () => {}, prices: { ratesOf: async (model) => rates[model] } });

describe("turnTokensOf", () => {
    it("reads what a prompt took by model, as codex-acp 2.17.0 answers it", () => {
        const count = { cachedInputTokens: 100_000, cacheWriteInputTokens: 10_000, inputTokens: 2000, outputTokens: 1000, reasoningOutputTokens: 400, totalTokens: 113_000 };

        expect(turnTokensOf({ _meta: { quota: { model_usage: [{ model: "gpt-a", token_count: count }], token_count: count } }, stopReason: "end_turn" })).toEqual([TURN]);
    });

    it("reads nothing from an answer that does not say", () => {
        for (const answer of [undefined, {}, { _meta: { quota: { model_usage: [], token_count: null } } }, { _meta: { quota: { model_usage: [{ model: 1 }] } } }]) {
            expect(turnTokensOf(answer)).toBeUndefined();
        }
    });
});

describe("CostEstimates", () => {
    it("adds up the prompts of a session, each kind of token at its own price", async () => {
        const estimates = estimatesWith({ "gpt-a": RATES });

        await expect(estimates.add(CODEX, [TURN])).resolves.toBeCloseTo(TURN_DOLLARS, 10);
        await expect(estimates.add(CODEX, [TURN])).resolves.toBeCloseTo(2 * TURN_DOLLARS, 10);
        await expect(estimates.add({ ...CODEX, placeId: "server" }, [TURN])).resolves.toBeCloseTo(TURN_DOLLARS, 10);
    });

    it("counts two prompts that end together once each", async () => {
        const estimates = estimatesWith({ "gpt-a": RATES });

        await Promise.all([estimates.add(CODEX, [TURN]), estimates.add(CODEX, [TURN])]);

        await expect(estimates.add(CODEX, [])).resolves.toBeCloseTo(2 * TURN_DOLLARS, 10);
    });

    it("goes on after a restart, when the session is loaded again", async () => {
        await estimatesWith({ "gpt-a": RATES }).add(CODEX, [TURN]);

        await expect(estimatesWith({ "gpt-a": RATES }).add({ ...CODEX, loaded: true }, [TURN])).resolves.toBeCloseTo(2 * TURN_DOLLARS, 10);
    });

    it("says nothing for a loaded session whose earlier prompts it never counted, now or later", async () => {
        const estimates = estimatesWith({ "gpt-a": RATES });

        await expect(estimates.add({ ...CODEX, loaded: true }, [TURN])).resolves.toBeUndefined();
        await expect(estimates.add(CODEX, [TURN])).resolves.toBeUndefined();
    });

    it("says nothing while a model has no price, and everything once it has one", async () => {
        await expect(estimatesWith({ "gpt-a": RATES }).add(CODEX, [TURN, { ...TURN, model: "gpt-new" }])).resolves.toBeUndefined();
        await expect(estimatesWith({ "gpt-a": RATES, "gpt-new": RATES }).add(CODEX, [TURN])).resolves.toBeCloseTo(3 * TURN_DOLLARS, 10);
    });

    it("says nothing any more once a prompt took something nobody can say", async () => {
        const estimates = estimatesWith({ "gpt-a": RATES });

        await estimates.add(CODEX, [TURN]);

        await expect(estimates.add(CODEX, undefined)).resolves.toBeUndefined();
        await expect(estimatesWith({ "gpt-a": RATES }).add(CODEX, [TURN])).resolves.toBeUndefined();
    });

    it("has a prompt saved before the prices are there, so an app that ends meanwhile lost nothing", async () => {
        const file = path.join(folder, "estimates.json");
        const never = { ratesOf: async (): Promise<undefined> => await new Promise(() => {}) };

        await estimatesWith({ "gpt-a": RATES }).add(CODEX, [TURN]);
        void new CostEstimates({ file, log: () => {}, prices: never }).add(CODEX, [TURN]);

        await expect(estimatesWith({ "gpt-a": RATES }).add(CODEX, [TURN])).resolves.toBeCloseTo(3 * TURN_DOLLARS, 10);
    });

    it("forgets every session when the computer is unpaired", async () => {
        const estimates = estimatesWith({ "gpt-a": RATES });

        await estimates.add(CODEX, [TURN]);
        estimates.clear();

        await expect(estimatesWith({ "gpt-a": RATES }).add(CODEX, [TURN])).resolves.toBeCloseTo(TURN_DOLLARS, 10);
    });
});

describe("AgentPrices", () => {
    const LIST = {
        data: [
            { cache_write_per_million: 6.25, cached_input_per_million: 0.5, id: "gpt-a", input_per_million: 5, output_per_million: 30, provider: "openai" },
            { id: "gpt-half", input_per_million: 5, provider: "openai" },
        ],
        object: "list",
    };
    const pricesWith = (answer: () => Response, now = () => NOW) => {
        const ask = vi.fn<typeof fetch>(async () => answer());

        return { ask, prices: new AgentPrices({ fetch: ask, file: path.join(folder, "prices.json"), gatewayUrl: "https://gateway.example", log: () => {}, now }) };
    };

    it("asks once, names nothing but the list, and keeps it over a restart for a day", async () => {
        const first = pricesWith(() => Response.json(LIST));

        await Promise.all([first.prices.ratesOf("gpt-a"), first.prices.ratesOf("gpt-a")]);

        await expect(first.prices.ratesOf("gpt-a")).resolves.toEqual(RATES);
        await expect(first.prices.ratesOf("gpt-half")).resolves.toBeUndefined();
        expect(first.ask).toHaveBeenCalledExactlyOnceWith("https://gateway.example/v1/agent-prices", expect.objectContaining({ credentials: "omit" }));

        const second = pricesWith(() => Response.json(LIST));

        await expect(second.prices.ratesOf("gpt-a")).resolves.toEqual(RATES);
        expect(second.ask).not.toHaveBeenCalled();
    });

    it("prices a session that comes while the list is asked for from the new list too", async () => {
        await pricesWith(() => Response.json(LIST)).prices.ratesOf("gpt-a");

        const dearer = { ...LIST, data: LIST.data.map((model) => (model.id === "gpt-a" ? { ...model, input_per_million: 9 } : model)) };
        const later = pricesWith(
            () => Response.json(dearer),
            () => NOW + 2 * DAY,
        );

        await expect(Promise.all([later.prices.ratesOf("gpt-a"), later.prices.ratesOf("gpt-a")])).resolves.toEqual([
            { ...RATES, input: 9 },
            { ...RATES, input: 9 },
        ]);
        expect(later.ask).toHaveBeenCalledOnce();
    });

    it("uses the old list while no newer one can be had, and does not ask at every turn", async () => {
        await pricesWith(() => Response.json(LIST)).prices.ratesOf("gpt-a");

        const later = pricesWith(
            () => new Response("no", { status: 503 }),
            () => NOW + 2 * DAY,
        );

        await expect(later.prices.ratesOf("gpt-a")).resolves.toEqual(RATES);
        await later.prices.ratesOf("gpt-a");
        expect(later.ask).toHaveBeenCalledOnce();
    });

    it("knows no price when the answer is no list, or the build names no gateway", async () => {
        await expect(pricesWith(() => new Response("<html>")).prices.ratesOf("gpt-a")).resolves.toBeUndefined();

        const none = new AgentPrices({ file: path.join(folder, "none.json"), gatewayUrl: undefined, log: () => {} });

        await expect(none.ratesOf("gpt-a")).resolves.toBeUndefined();
    });
});
