/**
 * The rules a choice of servers is judged by (`projects/tool-choice-rules.ts`): absent keeps everything, a list keeps what it names, a
 * server whose address another saved server shares is kept under no choice, and keys are checked before they are stored.
 */
import { describe, expect, it } from "vitest";

import { connectorServerKey, mcpServerKey } from "../bots/tool-selectors";
import { normalizeProjectToolKeys, projectChoiceKeepsServer, sharedServerKeys } from "./tool-choice-rules";

const DOCS_URL = "https://docs.example/mcp";
const DOCS = mcpServerKey(DOCS_URL) ?? "";
const GMAIL = connectorServerKey("gmail") ?? "";

describe("projectChoiceKeepsServer", () => {
    it("keeps everything without a choice, what a list names, and nothing under an empty list", () => {
        expect(projectChoiceKeepsServer(null, { url: DOCS_URL })).toBe(true);
        expect(projectChoiceKeepsServer([DOCS], { url: DOCS_URL })).toBe(true);
        expect(projectChoiceKeepsServer([DOCS], { url: "https://other.example/mcp" })).toBe(false);
        expect(projectChoiceKeepsServer([GMAIL], { connectorSlug: "gmail" })).toBe(true);
        expect(projectChoiceKeepsServer([], { connectorSlug: "gmail" })).toBe(false);
    });

    it("keeps neither of two saved servers that share an address, though the list names it", () => {
        const shared = sharedServerKeys([DOCS_URL, "https://mail.example/mcp", DOCS_URL]);

        expect(shared).toStrictEqual(new Set([DOCS]));
        expect(projectChoiceKeepsServer([DOCS], { url: DOCS_URL }, shared)).toBe(false);
        // Nothing is narrowed without a choice, so a shared address changes nothing then; a connector's key is its slug, never shared.
        expect(projectChoiceKeepsServer(null, { url: DOCS_URL }, shared)).toBe(true);
        expect(projectChoiceKeepsServer([GMAIL], { connectorSlug: "gmail" }, shared)).toBe(true);
    });
});

describe("normalizeProjectToolKeys", () => {
    it("keeps canonical keys once, and refuses a name, a computer's key or a malformed one", () => {
        expect(normalizeProjectToolKeys([DOCS, ` ${DOCS} `, GMAIL])).toStrictEqual({ keys: [DOCS, GMAIL] });

        for (const bad of ["Docs", "device=abc", "mcp=%", "mcp=https://docs.example/mcp"]) {
            expect(normalizeProjectToolKeys([bad])).toHaveProperty("error");
        }
    });
});
