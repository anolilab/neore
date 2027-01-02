import { describe, expect, it } from "vitest";

import { webSearchOff } from "./web-search-off";

const configOf = (current?: string): unknown => {
    const off = webSearchOff(current === undefined ? {} : { CODEX_CONFIG: current });

    return off === undefined ? undefined : JSON.parse(off.env.CODEX_CONFIG ?? "");
};

const FEATURES = { apps: false, browser_use: false, browser_use_external: false, computer_use: false, image_generation: false, in_app_browser: false, plugins: false };

describe("Codex with web search off", () => {
    it("is told so, with the features that reach other services", () => {
        expect(configOf()).toEqual({ features: FEATURES, web_search: "disabled" });
    });

    it("keeps what else the person set, and nothing of theirs says otherwise, also not written with dots", () => {
        const theirs = {
            features: { other: true, plugins: true },
            "features.apps": true,
            "features.mine": true,
            model: "x",
            profile: "p",
            profiles: { p: { web_search: "live" } },
            "profiles.p.web_search": "live",
            web_search: "live",
        };

        expect(configOf(JSON.stringify(theirs))).toEqual({ features: { ...FEATURES, mine: true, other: true }, model: "x", web_search: "disabled" });
    });

    it("is not to be had when what the person set for it cannot be read", () => {
        expect(configOf("{")).toBeUndefined();
        expect(configOf("[]")).toBeUndefined();
    });

    it("holds only for the agent it was measured with, or a later version", () => {
        const off = webSearchOff({});
        const agentId = "@agentclientprotocol/codex-acp";

        for (const agentVersion of ["2.18.0", "2.19.0", "3.0.0"]) {
            expect(off?.isTakenBy({ agentId, agentVersion })).toBe(true);
        }

        for (const agentVersion of ["2.17.9", "", "x"]) {
            expect(off?.isTakenBy({ agentId, agentVersion })).toBe(false);
        }

        expect(off?.isTakenBy({ agentId: "@agentclientprotocol/claude-agent-acp", agentVersion: "2.18.0" })).toBe(false);
    });
});
