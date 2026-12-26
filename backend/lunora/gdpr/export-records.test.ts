/**
 * The export file and the person's own small tables (`gdpr/records-export.ts`): the sections the workflow stored are read back into one
 * `records` block, only the sections this build knows, held to what the rest of the file leaves, and never written without a prefix to
 * read them from.
 */
import { describe, expect, it } from "vitest";

import { recordsExportKey } from "./records-export";
import { generateExportFile } from "./steps";

type Handler = { handler: (ctx: unknown, args: unknown) => Promise<string> };
type Written = { records: Record<string, { cut: boolean; rows: unknown[] }> };

const PREFIX = "gdpr-exports/browser-user-1/run-1/";
const MiB = 1024 * 1024;

const exportWith = async (stored: Record<string, unknown>, extra: Record<string, unknown> = {}, fillerBytes = 0): Promise<Written> => {
    let written: Blob | undefined;
    const ctx = {
        // One empty last page, whichever collector asks: every list a collector reads is there and empty.
        runQuery: async () => {
            return {
                cards: [],
                continueCursor: undefined,
                cursor: undefined,
                events: [],
                feedback: [],
                follows: [],
                ids: [],
                installs: [],
                isDone: true,
                items: [],
                next: undefined,
                page: [],
                projects: [],
                readBytes: 0,
                revisions: [],
                rows: [],
                runs: [],
                sessions: [],
                shares: [],
                slots: [],
                triggers: [],
            };
        },
        storage: {
            download: async (key: string) => {
                const value = stored[key];

                if (value === undefined) {
                    return null;
                }

                const text = JSON.stringify(value);

                return { body: new Blob([text]).stream(), size: text.length };
            },
            store: async (_key: string, blob: Blob) => {
                written = blob;
            },
        },
    };

    await (generateExportFile as unknown as Handler).handler(ctx, {
        browserPrefix: PREFIX,
        conversations: "c".repeat(fillerBytes),
        files: {},
        profile: {},
        prompts: {},
        requestId: "request-1",
        settings: {},
        userEmail: "user@example.test",
        userId: "user-1",
        ...extra,
    });

    // The real store refuses a blob past the limit (`maxSize`), so the size is part of the answer.
    expect(written!.size).toBeLessThanOrEqual(32 * MiB);

    return JSON.parse(await written!.text()) as Written;
};

describe("generateExportFile and the records", () => {
    it("carries each section the workflow stored, as it was stored", async () => {
        const presets = { cut: false, rows: [{ name: "Legal", prompt: "Be exact." }] };
        const variables = { cut: true, rows: [{ threadId: "chat-1", variables: [] }] };
        const file = await exportWith(
            { [recordsExportKey(PREFIX, "systemPromptPresets")]: presets, [recordsExportKey(PREFIX, "threadVariables")]: variables },
            { recordSections: ["systemPromptPresets", "threadVariables"] },
        );

        expect(file.records).toStrictEqual({ systemPromptPresets: presets, threadVariables: variables });
    });

    it("writes an empty block when no section was stored, as an export queued before the records had no such argument", async () => {
        const without = await exportWith({});
        const empty = await exportWith({}, { recordSections: [] });

        expect(without.records).toStrictEqual({});
        expect(empty.records).toStrictEqual({});
    });

    it("leaves out a section name this build does not know, and reads only what it was told is stored", async () => {
        const file = await exportWith(
            {
                [`${PREFIX}records-apikey.json`]: { cut: false, rows: [{ key: "A-KEY-THAT-MUST-NOT-APPEAR" }] },
                [recordsExportKey(PREFIX, "threadVariables")]: { cut: false, rows: [{ threadId: "chat-1" }] },
            },
            { recordSections: ["apikey", "threadVariables"] },
        );

        expect(Object.keys(file.records)).toStrictEqual(["threadVariables"]);
        expect(JSON.stringify(file)).not.toContain("A-KEY-THAT-MUST-NOT-APPEAR");
    });

    it("fails the export rather than write it without sections it was told are stored, when there is no prefix to read them from", async () => {
        await expect(exportWith({}, { browserPrefix: undefined, recordSections: ["threadVariables"] })).rejects.toThrow("without a prefix");
    });

    it("cuts a section to what the rest of the file leaves under its size limit, and says so", async () => {
        const rows = Array.from({ length: 5 }, (_unused, index) => {
            return { index, text: "t".repeat(300 * 1024) };
        });
        const file = await exportWith(
            { [recordsExportKey(PREFIX, "systemPromptPresets")]: { cut: false, rows } },
            { recordSections: ["systemPromptPresets"] },
            Math.floor(31.5 * MiB),
        );
        const section = file.records["systemPromptPresets"]!;

        expect(section.cut).toBe(true);
        expect(section.rows.length).toBeGreaterThan(0);
        expect(section.rows.length).toBeLessThan(5);
    });
});
