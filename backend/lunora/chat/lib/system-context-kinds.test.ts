import { describe, expect, it } from "vitest";

import { SAFE_SYSTEM_CONTEXT } from "../../vault/site-login-turn";
import { agentPromptKinds, type AgentPromptPieces, resumedSystemContext, type SystemContextPieces, systemContextKinds } from "./system-context-kinds";

const none: SystemContextPieces = {
    bot: null,
    knowledge: false,
    learnedProcedures: false,
    memories: false,
    personalization: false,
    personalizationByImpersonator: false,
    project: false,
    systemPrompt: undefined,
    threadLanguage: false,
};

const safe = (kinds: ReadonlyArray<string>): boolean => kinds.every((kind) => SAFE_SYSTEM_CONTEXT.has(kind));

describe(systemContextKinds, () => {
    it("names the app's instructions, the owner's personalization and the teammate's instructions as the safe kinds", () => {
        const kinds = systemContextKinds({ ...none, bot: { instructionsByImpersonator: false }, personalization: true });

        expect(kinds).toStrictEqual(["instructions", "personalization", "teammate"]);
        expect(safe(kinds)).toBe(true);
    });

    it("gives personalization an admin wrote while acting as the owner a kind the verdict refuses, set or blanked since", () => {
        for (const personalization of [true, false]) {
            const kinds = systemContextKinds({ ...none, personalization, personalizationByImpersonator: true });

            expect(kinds).toContain("personalization-impersonated");
            expect(safe(kinds)).toBe(false);
        }
    });

    it("gives a teammate whose instructions an admin wrote a kind the verdict refuses", () => {
        const kinds = systemContextKinds({ ...none, bot: { instructionsByImpersonator: true } });

        expect(kinds).toContain("teammate-impersonated");
        expect(safe(kinds)).toBe(false);
    });

    it("names a project whose text another member may have written apart from the person's own, and neither is safe", () => {
        expect(systemContextKinds({ ...none, project: true })).toContain("project");
        expect(systemContextKinds({ ...none, project: true })).not.toContain("project-shared");
        expect(systemContextKinds({ ...none, project: true, projectByOthers: true })).toContain("project-shared");
        expect(systemContextKinds({ ...none, project: true, projectByOthers: true })).not.toContain("project");
        expect(safe(systemContextKinds({ ...none, project: true, projectByOthers: true }))).toBe(false);
    });

    it("names every other piece, and none of them is safe", () => {
        for (const pieces of [
            { memories: true },
            { knowledge: true },
            { learnedProcedures: true },
            { project: true },
            { threadLanguage: true },
            { systemPrompt: "thread" as const },
            { systemPrompt: "request" as const },
        ]) {
            expect(safe(systemContextKinds({ ...none, ...pieces }))).toBe(false);
        }
    });
});

const noAgentPieces: AgentPromptPieces = {
    enabledSkills: false,
    fileNote: false,
    hasAgentMode: false,
    hasSearchMode: false,
    refusedServers: false,
    skillInstructions: false,
    taskPlan: false,
};

describe(agentPromptKinds, () => {
    it("names our own mode text and the task plan as safe kinds", () => {
        const kinds = agentPromptKinds({ ...noAgentPieces, hasAgentMode: true, hasSearchMode: true, taskPlan: true });

        expect(kinds).toStrictEqual(["agent-mode", "search-mode", "task-plan"]);
        expect(safe(kinds)).toBe(true);
    });

    it("names the note that a saved server was left out as a safe kind: it is fixed text with no server name", () => {
        const kinds = agentPromptKinds({ ...noAgentPieces, refusedServers: true });

        expect(kinds).toStrictEqual(["refused-servers"]);
        expect(safe(kinds)).toBe(true);
    });

    it("gives skills, an invoked skill's instructions and the attached-documents note kinds the verdict refuses", () => {
        for (const pieces of [{ enabledSkills: true }, { skillInstructions: true }, { fileNote: true }]) {
            const kinds = agentPromptKinds({ ...noAgentPieces, ...pieces });

            expect(kinds).toHaveLength(1);
            expect(safe(kinds)).toBe(false);
        }
    });

    it("adds a kind for skill text someone else may have written beside the skill's own kind, and none with no skill text", () => {
        expect(agentPromptKinds({ ...noAgentPieces, enabledSkills: true, skillsByOthers: true })).toStrictEqual(["skills", "skills-by-others"]);
        expect(agentPromptKinds({ ...noAgentPieces, skillInstructions: true, skillsByOthers: true })).toStrictEqual(["skill-instructions", "skills-by-others"]);
        expect(agentPromptKinds({ ...noAgentPieces, skillsByOthers: true })).toStrictEqual([]);
    });
});

describe(resumedSystemContext, () => {
    it("keeps a kind the first invocation recorded when a resume rebuilds the prompt without that source", () => {
        // The first run had a skill enabled; the owner disabled it before the rate-limit resume.
        const kinds = resumedSystemContext(["instructions"], ["instructions", "skills"], true);

        expect(kinds).toStrictEqual(["instructions", "skills"]);
        expect(safe(kinds)).toBe(false);
    });

    it("adds what the resume newly built", () => {
        expect(resumedSystemContext(["instructions", "memories"], ["instructions"], true)).toStrictEqual(["instructions", "memories"]);
    });

    it("refuses a resume whose stored arguments recorded no kinds", () => {
        expect(safe(resumedSystemContext(["instructions"], undefined, true))).toBe(false);
    });

    it("runs a first invocation on what it built", () => {
        expect(resumedSystemContext(["instructions"], undefined, false)).toStrictEqual(["instructions"]);
    });
});
