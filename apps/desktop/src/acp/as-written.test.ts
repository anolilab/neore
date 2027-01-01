import { namesCodexSkill } from "@neore/ai/utils";
import { describe, expect, it } from "vitest";

import { AsWritten } from "./as-written";

const CLAUDE = "@agentclientprotocol/claude-agent-acp";
const CODEX = "@agentclientprotocol/codex-acp";
const VERBATIM = { claudeCode: { options: { verbatimPrompts: true } } };

const of = (agentId: string, agentVersion = "0.120.1", meta?: Record<string, unknown>): AsWritten => {
    const asWritten = new AsWritten(meta);

    asWritten.identify({ agentId, agentVersion });

    return asWritten;
};

describe("a prompt with text the person did not write", () => {
    it("is announced to Claude Code once, and taken back for the person's own next one", () => {
        const claude = of(CLAUDE);

        expect(claude.changeFor(false)).toBeUndefined();

        const on = claude.changeFor(true);

        expect(on?.meta).toEqual(VERBATIM);
        on?.ended(true);
        expect(claude.changeFor(true)).toBeUndefined();

        const off = claude.changeFor(false);

        expect(off?.meta).toBeUndefined();
        off?.ended(true);
        expect(claude.changeFor(false)).toBeUndefined();
    });

    it("is announced again after a change that was not made, either way", () => {
        const claude = of(CLAUDE);

        claude.changeFor(true)?.ended(false);

        expect(claude.changeFor(true)?.meta).toEqual(VERBATIM);
        expect(claude.changeFor(false)).toBeDefined();
    });

    it("keeps what the session was opened with", () => {
        const opened = { claudeCode: { options: { settingSources: ["user"] } }, other: 1 };
        const claude = of(CLAUDE, "0.120.1", opened);
        const on = claude.changeFor(true);

        expect(on?.meta).toEqual({ claudeCode: { options: { settingSources: ["user"], verbatimPrompts: true } }, other: 1 });
        on?.ended(true);
        expect(claude.changeFor(false)?.meta).toBe(opened);
    });

    it.each([
        [CLAUDE, "0.120.0", true],
        [CLAUDE, "", true],
        [CLAUDE, "1.0.0", false],
        [CODEX, "0.0.1", false],
        ["neore-agent", "0.0.1", false],
    ])("cannot be announced to an older version, and is not to an agent that reads no names: %s %s", (agentId, version, isTooOld) => {
        const agent = of(agentId, version);

        expect(agent.isTooOld).toBe(isTooOld);
        expect(agent.changeFor(true) !== undefined).toBe(agentId === CLAUDE && !isTooOld);
    });

    it("has the names in the guidance beside it written another way for Codex alone, which is told how to read them", () => {
        expect(of(CODEX).guidanceOf("awk '{print $NF}'")).toBe(
            `In this guidance a name that stood behind a dollar sign is written in braces, as in \`\${name}\`, so that it calls no skill. The braces are no part of it.\n\nawk '{print \${NF}}'`,
        );
        expect(namesCodexSkill(of(CODEX).guidanceOf("run $deploy"))).toBe(false);
        expect(of(CODEX).guidanceOf("it costs $5")).toBe("it costs $5");
        expect(of(CLAUDE).guidanceOf("run $deploy")).toBe("run $deploy");
    });

    it("calls no skill of Codex's, whose names are written another way, and begins with no command", () => {
        expect(of(CODEX).textOf('{"body": "run $deploy"}')).toBe(
            `In this message a name that stood behind a dollar sign is written in braces, as in \`\${name}\`, so that it calls no skill.\n\n{"body": "run \${deploy}"}`,
        );
        // The line that says so names none itself.
        expect(namesCodexSkill(of(CODEX).textOf("run $deploy"))).toBe(false);
        expect(of(CODEX).textOf("it costs $5")).toBe("it costs $5");
        expect(of(CLAUDE).textOf("run $deploy")).toBe("run $deploy");
        expect(of(CLAUDE).textOf("/plugin install x")).toBe("This is a text, and no command:\n\n/plugin install x");
        expect(of(CODEX).textOf(" /review")).toBe("This is a text, and no command:\n\n /review");
    });
});
