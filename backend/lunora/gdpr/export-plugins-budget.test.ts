/** The plugin rows are read within what the ACP sessions leave of the read budget: an endless collector stops, and the section is marked as cut only if rows remain. */
import { describe, expect, it } from "vitest";

import { PLUGINS_READ_BYTES } from "./read-budget";
import { generateExportFile } from "./steps";

type Handler = { handler: (ctx: unknown, args: unknown) => Promise<string> };

type PluginPage = { continueCursor?: string; hasMore?: boolean; installs: unknown[]; items: unknown[]; readBytes: number; slots: unknown[] };

const exportWith = async (pluginQuery: (args: { cursor?: string; peek?: boolean }) => PluginPage, fillerBytes = 0) => {
    let written: Blob | undefined;
    const ctx = {
        runQuery: async (reference: { __lunoraRef?: string }, args: { cursor?: string; peek?: boolean }) => {
            if (String(reference.__lunoraRef).includes("collectPluginsForExport")) {
                return pluginQuery(args);
            }

            // One empty last page, whichever collector asks: every list a collector reads is there and empty.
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
            download: async () => null,
            store: async (_key: string, blob: Blob) => {
                written = blob;
            },
        },
    };

    await (generateExportFile as unknown as Handler).handler(ctx, {
        browserPrefix: "gdpr-exports/browser-user-1/run-1/",
        conversations: "c".repeat(fillerBytes),
        files: {},
        profile: {},
        prompts: {},
        requestId: "request-1",
        settings: {},
        userEmail: "user@example.test",
        userId: "user-1",
    });

    // The real store refuses a blob past the limit (`maxSize`), so the size is part of the answer.
    expect(written!.size).toBeLessThanOrEqual(32 * 1024 * 1024);

    return JSON.parse(await written!.text()) as { plugins: { items: unknown[]; slots: unknown[]; truncated: boolean } };
};

describe("generateExportFile and the plugin rows", () => {
    it("charges the plugin reads to the budget, stops at it, and marks the section as cut", async () => {
        let pluginCalls = 0;
        const file = await exportWith((args) => {
            if (args.peek) {
                return { hasMore: true, installs: [], items: [], readBytes: 0, slots: [] };
            }

            pluginCalls += 1;

            return { continueCursor: "t:more", installs: [], items: [{ entryKey: "skill:a" }], readBytes: 700 * 1024, slots: [] };
        });

        expect(file.plugins.truncated).toBe(true);
        expect(pluginCalls).toBe(Math.ceil(PLUGINS_READ_BYTES / (700 * 1024)));
        expect(file.plugins.items).toHaveLength(pluginCalls);
    });

    it("does not mark the section as cut when the budget runs out with nothing left to read", async () => {
        const file = await exportWith((args) => {
            if (args.peek) {
                return { hasMore: false, installs: [], items: [], readBytes: 0, slots: [] };
            }

            return { continueCursor: "t:", installs: [{ id: "i1" }], items: [], readBytes: PLUGINS_READ_BYTES, slots: [] };
        });

        expect(file.plugins.truncated).toBe(false);
    });

    it("exports the install slots from the pages", async () => {
        const file = await exportWith(() => {
            return { installs: [], items: [], readBytes: 10, slots: [{ createdAt: 1, pluginSlug: "daily-brief", userId: "user-1" }] };
        });

        expect(file.plugins.slots).toEqual([{ createdAt: 1, pluginSlug: "daily-brief", userId: "user-1" }]);
    });

    it("cuts the plugin rows to what the rest of the export leaves under the file's size limit, and marks the section as cut", async () => {
        const row = { entryKey: "x".repeat(100 * 1024) };
        const file = await exportWith(
            (args) => {
                if (args.peek) {
                    return { hasMore: false, installs: [], items: [], readBytes: 0, slots: [] };
                }

                return { installs: [], items: [row, row, row], readBytes: 10, slots: [] };
            },
            32 * 1024 * 1024 - 150 * 1024,
        );

        expect(file.plugins.truncated).toBe(true);
        expect(file.plugins.items).toHaveLength(1);
    });

    it("leaves out a link whose install the export did not list, and marks the section as cut", async () => {
        const file = await exportWith(() => {
            return {
                installs: [{ id: "i1" }],
                items: [
                    { entryKey: "skill:a", installId: "i1" },
                    { entryKey: "skill:b", installId: "guest-install" },
                ],
                readBytes: 10,
                slots: [],
            };
        });

        expect(file.plugins.items).toEqual([{ entryKey: "skill:a", installId: "i1" }]);
        expect(file.plugins.truncated).toBe(true);
    });
});
