/** The plugin rows are read within what the ACP sessions leave of the read budget: an endless collector stops, and the section is marked as cut only if rows remain. */
import { describe, expect, it } from "vitest";

import { PLUGINS_READ_BYTES } from "./read-budget";
import { generateExportFile } from "./steps";

type Handler = { handler: (ctx: unknown, args: unknown) => Promise<string> };

type PluginPage = { continueCursor?: string; hasMore?: boolean; installs: unknown[]; items: unknown[]; readBytes: number; slots: unknown[] };

const exportWith = async (pluginQuery: (args: { cursor?: string; peek?: boolean }) => PluginPage) => {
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
        conversations: "",
        files: {},
        profile: {},
        prompts: {},
        requestId: "request-1",
        settings: {},
        userEmail: "user@example.test",
        userId: "user-1",
    });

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
});
