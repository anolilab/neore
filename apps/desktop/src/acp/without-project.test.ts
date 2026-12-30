import { describe, expect, it } from "vitest";

import type { ProjectAlone } from "./without-project";
import { withoutProject } from "./without-project";

const PROJECT: ProjectAlone = { ask: ["Bash(git push:*)"], deny: ["Read(./.env)"], folders: ["/work/tree", "/work/repo"] };
const plan = (args: string[], env: Record<string, string> = {}, command = "/usr/bin/node") => {
    return { args, command, env };
};
const codexOf = (current?: string) => {
    const found = withoutProject(plan(["/x/node_modules/@agentclientprotocol/codex-acp/dist/index.js"], current === undefined ? {} : { CODEX_CONFIG: current }), PROJECT);

    return found === undefined ? undefined : (JSON.parse(found.env.CODEX_CONFIG ?? "") as Record<string, unknown>);
};

const UNTRUSTED = { "/work/repo": { trust_level: "untrusted" }, "/work/tree": { trust_level: "untrusted" } };

describe("an agent without the project's own settings", () => {
    it("is Claude Code with the person's settings alone, and with what the project forbids", () => {
        for (const start of [plan(["/x/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"]), plan(["-y", "@agentclientprotocol/claude-agent-acp@0.120.1"], {}, "npx"), plan([], {}, "/opt/claude-agent-acp")]) {
            expect(withoutProject(start, PROJECT)).toMatchObject({
                env: {},
                sessionMeta: { claudeCode: { options: { settings: { permissions: { ask: ["Bash(git push:*)"], deny: ["Read(./.env)"] } }, settingSources: ["user"] } } },
            });
        }
    });

    it("is Codex told that none of the project's folders is trusted, beside what else it is told", () => {
        expect(codexOf()).toEqual({ projects: UNTRUSTED });
        expect(codexOf(JSON.stringify({ model: "x", projects: { "/work/repo": { trust_level: "trusted" } }, 'projects."/work/tree".trust_level': "trusted" }))).toEqual({
            model: "x",
            projects: UNTRUSTED,
        });
    });

    it("is not to be had when what the person set for it cannot be read, nor of an agent this is not known of", () => {
        expect(codexOf("{")).toBeUndefined();
        expect(codexOf("[]")).toBeUndefined();
        expect(withoutProject(plan(["acp"], {}, "opencode"), PROJECT)).toBeUndefined();
        expect(withoutProject(plan(["/x/claude-agent-acp-wrapper/index.js"]), PROJECT)).toBeUndefined();
    });

    it("is one only when the agent it was measured with answers, or a later version", () => {
        const found = withoutProject(plan([], {}, "claude-agent-acp"), PROJECT);
        const agentId = "@agentclientprotocol/claude-agent-acp";

        for (const agentVersion of ["0.120.1", "0.121.0", "1.0.0"]) {
            expect(found?.isTakenBy({ agentId, agentVersion })).toBe(true);
        }

        for (const agentVersion of ["0.99.9", "0.120.0", "", "x"]) {
            expect(found?.isTakenBy({ agentId, agentVersion })).toBe(false);
        }

        expect(found?.isTakenBy({ agentId: "@agentclientprotocol/codex-acp", agentVersion: "2.18.0" })).toBe(false);
    });
});
