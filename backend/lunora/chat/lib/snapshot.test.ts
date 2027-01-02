/**
 * What a snapshot freezes, without the harness: `buildSnapshotMessages` is a pure projection. The stored-link flows are in
 * `chat/snapshots.test.ts`.
 */
import { describe, expect, it } from "vitest";

import { REDACTED } from "../../lib/secret-redaction";
import { documentTextPart } from "./attached-text";
import { buildSnapshotMessages } from "./snapshot";

const KEY_A = ["sk", "proj", "ab12".repeat(9)].join("-");
const KEY_B = ["sk", "proj", "cd34".repeat(9)].join("-");

const byText = (left: string, right: string): number => left.localeCompare(right);

const message = (role: "assistant" | "user", parts: unknown[]) => {
    return { _creationTime: 1, parts, role };
};

const toolCall = (input: unknown, output?: unknown) => {
    return { input, output, state: "output-available", toolCallId: "t1", toolName: "lookup", type: "dynamic-tool" };
};

describe("tool details with credential-shaped keys", () => {
    it("keeps both entries when two keys redact to the same placeholder, and never the original keys", () => {
        const [result] = buildSnapshotMessages([message("assistant", [toolCall({ [KEY_A]: "first", [KEY_B]: "second" })])], true);
        const [part] = result!.parts;
        const input = JSON.parse((part as { input: string }).input) as Record<string, string>;

        expect(Object.values(input).toSorted(byText)).toEqual(["first", "second"]);
        expect(Object.keys(input)).toEqual([REDACTED, `${REDACTED} (2)`]);
        expect(JSON.stringify(result)).not.toContain(KEY_A);
        expect(JSON.stringify(result)).not.toContain(KEY_B);
    });

    it("does not rename a key that is already distinct, and keeps a literal key that looks like a placeholder", () => {
        const [result] = buildSnapshotMessages([message("assistant", [toolCall({ [KEY_A]: "first", query: "q", [REDACTED]: "second" })])], true);
        const input = JSON.parse((result!.parts[0] as { input: string }).input) as Record<string, string>;

        expect(input.query).toBe("q");
        expect(Object.values(input).toSorted(byText)).toEqual(["first", "q", "second"]);
        expect(Object.keys(input)).toHaveLength(3);
    });

    it("blanks a credential-named key's value and keeps the other entries", () => {
        const [result] = buildSnapshotMessages([message("assistant", [toolCall({ password: "hunter2", query: "q" })])], true);
        const input = JSON.parse((result!.parts[0] as { input: string }).input) as Record<string, string>;

        expect(input).toEqual({ password: REDACTED, query: "q" });
    });
});

describe("display labels", () => {
    it("redacts a tool name, with tool details off as well as on", () => {
        const secretTool = { toolName: KEY_A, type: "dynamic-tool" };

        for (const includeToolDetails of [false, true]) {
            const [result] = buildSnapshotMessages([message("assistant", [secretTool])], includeToolDetails);

            expect(JSON.stringify(result)).not.toContain(KEY_A);
            expect(result!.parts[0]).toMatchObject({ toolName: REDACTED, type: "tool" });
        }
    });

    it("redacts an attachment's media type and leaves an ordinary one", () => {
        const [result] = buildSnapshotMessages(
            [
                message("user", [
                    { mediaType: `application/${KEY_A}`, type: "file", url: "https://signed.example/x" },
                    { mediaType: "application/pdf", type: "file", url: "https://signed.example/y" },
                ]),
            ],
            false,
        );
        const types = result!.parts.map((part) => (part as { mediaType?: string }).mediaType);

        expect(JSON.stringify(result)).not.toContain(KEY_A);
        expect(types[1]).toBe("application/pdf");
    });

    it("keeps ordinary tool names as they are", () => {
        const names = ["web_search", "mcp_github_create_pull_request_review_comment", "browser"];
        const calls = names.map((name) => {
            return { toolName: name, type: "dynamic-tool" };
        });
        const [result] = buildSnapshotMessages([message("assistant", calls)], true);

        expect(result!.parts.map((part) => (part as { toolName: string }).toolName)).toEqual(names);
    });
});

describe("typed text that only resembles an attachment", () => {
    const textsOf = (text: string) => {
        const [result] = buildSnapshotMessages([message("user", [{ text, type: "text" }])], false);

        return result?.parts;
    };

    it("keeps a prompt whose later line opens like a label but has no closing bracket", () => {
        expect(textsOf("Explain this marker:\n[Document: oops")).toEqual([{ text: "Explain this marker:\n[Document: oops", type: "text" }]);
    });

    it("keeps a line that opens with a label and carries on as prose", () => {
        expect(textsOf("[Document: x] is how a reply opens")).toEqual([{ text: "[Document: x] is how a reply opens", type: "text" }]);
    });

    it("keeps a label with no name and an unfinished unnamed label", () => {
        expect(textsOf("[Document:]")).toEqual([{ text: "[Document:]", type: "text" }]);
        expect(textsOf("[Attached Document")).toEqual([{ text: "[Attached Document", type: "text" }]);
    });

    it("still replaces what the chat start and messenger store: a complete label, with the body never kept", () => {
        for (const text of [
            documentTextPart("contract.pdf", "SECRET-CLAUSE").text,
            documentTextPart(undefined, "SECRET-CLAUSE").text,
            documentTextPart("a\nb.pdf", "SECRET-CLAUSE").text,
            "[Document: notes.txt]\nSECRET-CLAUSE",
            "typed before\n[Document: notes.txt]\nSECRET-CLAUSE",
        ]) {
            const parts = textsOf(text);

            expect(parts).toEqual([{ type: "attachment" }]);
            expect(JSON.stringify(parts)).not.toContain("SECRET-CLAUSE");
        }
    });

    it("still replaces a captured page by its structural marker, and a page label line", () => {
        const [marked] = buildSnapshotMessages(
            [message("user", [{ providerMetadata: { neore: { pageContext: { url: "https://example.com" } } }, text: "page body", type: "text" }])],
            false,
        );

        expect(marked!.parts).toEqual([{ type: "attachment" }]);
        expect(textsOf("[Web page context]\nbody")).toEqual([{ type: "attachment" }]);
    });
});

const STEP_COUNTS = /hostSteps|hostHelpers|durationMs|execute/u;

describe("the step counts of a coding agent's reply", () => {
    it("never reach a snapshot, with or without tool details", () => {
        const reply = {
            ...message("assistant", [{ text: "Done.", type: "text" }]),
            hostHelpers: { done: 1, times: [{ durationMs: 58_000, result: "done" }] },
            hostSteps: { durationMs: 73_000, failed: 1, kinds: { execute: 4 } },
        };
        const shown = JSON.stringify([true, false].map((includeToolDetails) => buildSnapshotMessages([reply], includeToolDetails)));

        expect(shown).toContain("Done.");
        expect(shown).not.toMatch(STEP_COUNTS);
    });
});
