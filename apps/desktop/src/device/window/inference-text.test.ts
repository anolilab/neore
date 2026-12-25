import { describe, expect, it } from "vitest";

import type { ServerUse } from "../../inference/host";
import type { ServerProbe } from "../../inference/probe";
import { linkChoices, linkLine, loadLine, modelLines, statusLine, useLines } from "./inference-text";

const probe = (overrides: Partial<ServerProbe>): ServerProbe => {
    return { checkedAt: 0, kind: "Ollama", latencyMs: 12, models: [{ id: "a" }], state: "ready", ...overrides };
};

describe(statusLine, () => {
    it("says when an answer is old, and why a server cannot be reached", () => {
        expect(statusLine({ isFresh: true, probe: probe({}) })).toBe("Ready. Ollama, 1 model, answered in 12 ms.");
        expect(statusLine({ isFresh: false, probe: probe({ detail: "EHOSTUNREACH", state: "down" }) })).toBe(
            "Not reachable (as of the last check). That computer cannot be reached.",
        );
        expect(statusLine({ isFresh: true, probe: probe({ state: "refused" }) })).toContain("different key");
        expect(statusLine({ isFresh: false })).toBe("Not asked yet.");
    });
});

describe(loadLine, () => {
    it("names only what the server reports", () => {
        expect(loadLine({ cache: { hitRate: 0.754 }, load: { running: 1, slots: 4, waiting: 0 } })).toBe(
            "1 of 4 answering · 0 waiting · 75% of prompt tokens came from its cache",
        );
        expect(loadLine({})).toBeUndefined();
    });
});

describe(useLines, () => {
    it("says what runs, how it went, and what to do about the last failure", () => {
        expect(
            useLines(
                {
                    line: { active: 1, waiting: 2 },
                    stats: {
                        cacheRate: 0.5,
                        failed: 1,
                        lastFailure: { at: 0, cause: "context-overflow", status: 400 },
                        requests: 3,
                        tokens: 1200,
                        tokensPerSecond: 41.23,
                        ttftMs: 850,
                    },
                },
                120_000,
            ),
        ).toStrictEqual([
            "From Neore now: 1 running, 2 waiting.",
            "From Neore so far: 3 requests · 1,200 tokens · first token after 0.8 s · 41.2 tokens per second · 50% of prompt tokens cached · 1 failed.",
            "Last failure 2 minutes ago (HTTP 400): The request was longer than the model's context window. Start a new chat, or serve the model with a larger window.",
        ]);
        expect(useLines({ line: { active: 0, waiting: 0 }, stats: { failed: 0, requests: 0, tokens: 0 } }, 0)).toStrictEqual([]);
    });
});

describe(modelLines, () => {
    it("lists the first models with their facts and counts the rest", () => {
        const models = Array.from({ length: 10 }, (_, index) => {
            return { id: `m${String(index)}` };
        });

        expect(modelLines([{ contextWindow: 8192, id: "x", loaded: true, vision: true }])).toStrictEqual(["x (8,192 tokens, reads images, loaded)"]);
        expect(modelLines(models).at(-1)).toBe("and 2 more models");
    });
});

describe("the coding agents' links", () => {
    const server = (id: string, state: ServerProbe["state"]): ServerUse => {
        return {
            baseUrl: "",
            hasKey: false,
            id,
            isFresh: true,
            limit: 1,
            limitIsSet: false,
            line: { active: 0, waiting: 0 },
            name: id,
            probe: probe({ models: [{ id: "a" }, { id: "b" }], state }),
            stats: { failed: 0, requests: 0, tokens: 0 },
        };
    };
    const link = { model: "b", serverId: "box" };

    it("offers each ready server's models, and what is linked also while its server is down", () => {
        expect(linkChoices([server("box", "ready"), server("off", "down")], undefined).map(({ name }) => name)).toStrictEqual(["box: a", "box: b"]);
        expect(linkChoices([server("box", "down")], link)).toStrictEqual([{ link, name: "box: b" }]);
        expect(linkChoices([server("box", "ready")], link)).toHaveLength(2);
    });

    it("says what a link does now", () => {
        const view = (enabled: boolean, state: ServerProbe["state"]) => {
            return { agentLinks: { agents: [], enabled }, servers: [server("box", state)] };
        };
        const agent = { key: "pi", label: "Pi" };

        expect(linkLine(agent, view(true, "ready"))).toContain("Not linked");
        expect(linkLine({ ...agent, link }, view(false, "ready"))).toContain("does nothing while the switch above is off");
        expect(linkLine({ ...agent, link }, view(true, "ready"))).toContain("Linked to box from its next session on");
        expect(linkLine({ ...agent, link }, view(true, "down"))).toContain("wait until the server is back");
        expect(linkLine({ ...agent, link: { ...link, serverId: "gone" } }, view(true, "ready"))).toContain("does not start until");
        expect(linkLine({ ...agent, taken: "CODEX_CONFIG" }, view(true, "ready"))).toContain("CODEX_CONFIG");
    });
});
