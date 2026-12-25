import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { isRefusedHere, isUntrustedProject, refusedFiles, trustQuestion, UNTRUSTED_FOR_CHAT, UNTRUSTED_PROJECT } from "./untrusted-project";

const CORE = fileURLToPath(new URL("../../../../packages/device-core/src/project_settings.rs", import.meta.url));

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

describe("the question", () => {
    it("names the folder and the files, and trusts nothing by default", () => {
        const question = trustQuestion("/work/app", ".mcp.json");

        expect(question).toMatchObject({ buttons: ["Cancel", "Trust the project"], cancelId: 0, defaultId: 0, message: "Trust the agent settings of /work/app?" });
        expect(question.detail).toContain("\n.mcp.json\n");
        expect(question.detail).toContain("later changes to these files are trusted too");
    });

    it("says what it is about for a server, whose files are not known here", () => {
        const question = trustQuestion("/srv/app", "", "build-box");

        expect(question.message).toBe("Trust the agent settings of /srv/app on build-box?");
        expect(question.detail).not.toContain("These files");
        expect(question.detail).toContain("could not be looked up just now");
    });

    it("keeps a long list to what a dialog can show", () => {
        expect(trustQuestion("/work/app", "x".repeat(5000)).detail.length).toBeLessThan(1200);
    });
});
