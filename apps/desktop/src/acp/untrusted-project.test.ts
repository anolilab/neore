import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { changesQuestion, isRefusedHere, isUntrustedProject, LOOK_MS, projectStanding, refusedFiles, trustQuestion, UNTRUSTED_FOR_CHAT, UNTRUSTED_PROJECT } from "./untrusted-project";

const CORE = fileURLToPath(new URL("../../../../packages/device-core/src/project_settings.rs", import.meta.url));
const BEFORE_WORK = /const BEFORE_WORK: Duration = Duration::from_secs\((\d+)\);/u;

describe("the core's refusal of a project nobody trusts", () => {
    it("is known by the core's own words", () => {
        expect(readFileSync(path.resolve(CORE), "utf8")).toContain(`"${UNTRUSTED_PROJECT}"`);
    });

    it("is found bare, as this computer's core gives it, and inside a server's longer text", () => {
        expect(isUntrustedProject(new Error(`${UNTRUSTED_PROJECT}: .mcp.json`))).toBe(true);
        expect(isUntrustedProject(new Error(`the agent closed its connection: ${UNTRUSTED_PROJECT}: .mcp.json`))).toBe(true);
        expect(isUntrustedProject(new Error("spawn claude ENOENT"))).toBe(false);
        expect(isUntrustedProject("text")).toBe(false);
    });

    it("is this computer's own only when it is the whole message, not when an agent's text repeats it", () => {
        expect(isRefusedHere(new Error(`${UNTRUSTED_PROJECT}: .mcp.json`))).toBe(true);
        expect(isRefusedHere(new Error(`the agent closed its connection: ${UNTRUSTED_PROJECT}: .mcp.json`))).toBe(false);
        expect(isRefusedHere(UNTRUSTED_PROJECT)).toBe(false);
    });

    it("gives the names of the files, and none for another failure", () => {
        expect(refusedFiles(new Error(`x: ${UNTRUSTED_PROJECT}: .claude/settings.json, .mcp.json`))).toBe(".claude/settings.json, .mcp.json");
        expect(refusedFiles(new Error("spawn claude ENOENT"))).toBe("");
    });

    it("tells a chat elsewhere where to go, and no file's name", () => {
        expect(UNTRUSTED_FOR_CHAT).toContain("trust the project under Coding agents");
        expect(UNTRUSTED_FOR_CHAT).not.toContain(".mcp.json");
    });
});

describe("whether a project is what the person accepted", () => {
    const said = async (answer: Promise<string>): Promise<string> => await projectStanding(answer, () => {});

    const rejects = async (): Promise<string> => {
        throw new Error("not approved");
    };

    it("is so only by the core's own word for it", async () => {
        await expect(said(Promise.resolve("same"))).resolves.toBe("same");
        await expect(said(Promise.resolve("none"))).resolves.toBe("none");
        await expect(said(Promise.resolve("changed"))).resolves.toBe("changed");
        await expect(said(Promise.resolve("untrusted"))).resolves.toBe("untrusted");
        await expect(said(Promise.resolve("fine"))).resolves.toBe("unknown");
        await expect(said(rejects())).resolves.toBe("unknown");
    });

    it("is not so when the core does not answer in time", async () => {
        vi.useFakeTimers();

        try {
            const answer = said(new Promise(() => {}));

            await vi.advanceTimersByTimeAsync(LOOK_MS);
            await expect(answer).resolves.toBe("unknown");
        } finally {
            vi.useRealTimers();
        }
    });

    it("is waited for longer than the core looks", () => {
        const core = readFileSync(path.resolve(path.dirname(CORE), "acp_project.rs"), "utf8");
        const seconds = Number(BEFORE_WORK.exec(core)?.[1]);

        expect(seconds).toBeGreaterThan(0);
        expect(LOOK_MS).toBeGreaterThanOrEqual((seconds + 5) * 1000);
    });
});

describe("the question", () => {
    it("names the folder and the files, and trusts nothing by default", () => {
        const question = trustQuestion("/work/app", ".mcp.json", { forOrigins: "kept" });

        expect(question).toMatchObject({ buttons: ["Cancel", "Trust the project"], cancelId: 0, defaultId: 0, message: "Trust the agent settings of /work/app?" });
        expect(question.detail).toContain("\n.mcp.json\n");
        expect(question.detail).toContain("later changes to these files are trusted too");
        expect(question.detail).toContain("A message from one of your API keys is refused after a change");
        expect(question.detail).not.toContain("could be read");
        // Nothing about keys for somebody who has let none in.
        expect(trustQuestion("/work/app", ".mcp.json").detail).not.toContain("API key");
    });

    it("says what it is about for a server, whose files are not known here", () => {
        const question = trustQuestion("/srv/app", "", { server: "build-box" });

        expect(question.message).toBe("Trust the agent settings of /srv/app on build-box?");
        expect(question.detail).not.toContain("These files");
        expect(question.detail).toContain("could not be looked up just now");
        expect(question.detail).not.toContain("API key");
    });

    it("says that messages of API keys stay out when not all of the files could be read", () => {
        expect(trustQuestion("/work/app", ".mcp.json", { forOrigins: "unread" }).detail).toContain("messages from your API keys stay out of this project");
        expect(changesQuestion("/work/app", ["a (new)"], false).detail).toContain("messages from your API keys stay out of this project");
    });

    it("of a trusted project names each file that is new or changed, and says how many it leaves out", () => {
        const question = changesQuestion("/work/app", [".claude/agents/x.md (changed)", ".mcp.json (new)"], true);

        expect(question).toMatchObject({ cancelId: 0, defaultId: 0, message: "2 agent settings are new or changed in /work/app since you trusted it. Trust them?" });
        expect(question.detail).toContain("\n.claude/agents/x.md (changed)\n.mcp.json (new)\n");
        expect(changesQuestion("/work/app", Array.from({ length: 27 }, (_, index) => `${String(index)}.md (new)`), true).detail).toContain("24.md (new)\nand 2 more");
    });

    it("keeps a long list to what a dialog can show", () => {
        expect(trustQuestion("/work/app", "x".repeat(5000)).detail.length).toBeLessThan(1200);
    });
});
