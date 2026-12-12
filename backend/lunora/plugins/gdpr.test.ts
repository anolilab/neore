import { describe, expect, it } from "vitest";

import { GLOBAL_USER_COLUMNS } from "../lib/account-merge";
import { collectPluginsForExport, dropLinksOfUnlistedInstalls, erasePluginsForUser } from "./gdpr";

const USER = "user-a";
const OTHER = "user-b";

interface Row {
    _id: string;
    installId?: string;
    userId: string;
}

/** A fake of the two `.global()` readers. Only `findMany` exists, as on the D1 backend, and it honours `limit`. */
const fakeCtx = (tables: { pluginInstalls: Row[]; pluginInstallSlots?: Row[]; pluginItems: Row[] }) => {
    const all = { pluginInstalls: tables.pluginInstalls, pluginInstallSlots: tables.pluginInstallSlots ?? [], pluginItems: tables.pluginItems };
    const deleted: string[] = [];
    let statements = 0;

    const reader = (rows: Row[]) => {
        return {
            findMany: async ({ consistency, limit, where }: { consistency?: string; limit: number; where: Record<string, string> }) => {
                // A replica that lags shows nothing: only a primary read sees the rows.
                if (consistency !== "primary") {
                    return { page: [] };
                }

                await Promise.resolve();
                statements += 1;

                return {
                    page: rows
                        .filter((row) => Object.entries(where).every(([key, value]) => (row as unknown as Record<string, string>)[key] === value))
                        .slice(0, limit),
                };
            },
        };
    };
    const db = {
        delete: async (table: string, id: string) => {
            await Promise.resolve();
            // A `.global()` delete reads its row, then deletes it: two D1 statements.
            statements += 2;
            deleted.push(`${table}:${id}`);

            const rows = all[table as keyof typeof all];

            rows.splice(
                rows.findIndex((row) => row._id === id),
                1,
            );
        },
        pluginInstalls: reader(all.pluginInstalls),
        pluginInstallSlots: reader(all.pluginInstallSlots),
        pluginItems: reader(all.pluginItems),
    };

    return { ctx: { db } as never, deleted, statements: () => statements };
};

const rows = (prefix: string, userId: string, count: number): Row[] =>
    Array.from({ length: count }, (_, index) => {
        return { _id: `${prefix}-${String(index)}`, userId };
    });

describe("erasePluginsForUser", () => {
    it("erases the person's links and installs, and no other person's rows", async () => {
        const { ctx, deleted } = fakeCtx({
            pluginInstalls: [...rows("install", USER, 2), ...rows("other-install", OTHER, 1)],
            pluginInstallSlots: rows("slot", USER, 1),
            pluginItems: [...rows("item", USER, 3), ...rows("other-item", OTHER, 2)],
        });

        expect(await erasePluginsForUser(ctx, USER)).toEqual({ hasMore: false });
        expect(deleted.toSorted((a, b) => a.localeCompare(b))).toEqual([
            "pluginInstalls:install-0",
            "pluginInstalls:install-1",
            "pluginInstallSlots:slot-0",
            "pluginItems:item-0",
            "pluginItems:item-1",
            "pluginItems:item-2",
        ]);
    });

    it("erases links that a stopped guest merge moved to the new account, with the install they name", async () => {
        const { ctx, deleted } = fakeCtx({
            pluginInstalls: rows("install", USER, 1),
            // Moved to the other account before the merge stopped: they name the guest's install but carry the new user id.
            pluginItems: [
                { _id: "moved-0", installId: "install-0", userId: OTHER },
                { _id: "moved-1", installId: "install-0", userId: OTHER },
                { _id: "kept", installId: "install-9", userId: OTHER },
            ],
        });

        expect(await erasePluginsForUser(ctx, USER)).toEqual({ hasMore: false });
        expect(deleted.toSorted((a, b) => a.localeCompare(b))).toEqual(["pluginInstalls:install-0", "pluginItems:moved-0", "pluginItems:moved-1"]);
    });

    it("keeps the install until every link it names is gone, when there are more than a call removes", async () => {
        const { ctx, deleted } = fakeCtx({
            pluginInstalls: rows("install", USER, 1),
            pluginItems: Array.from({ length: 8 }, (_, index) => {
                return { _id: `moved-${String(index)}`, installId: "install-0", userId: OTHER };
            }),
        });
        let calls = 0;

        for (;;) {
            calls += 1;

            const { hasMore } = await erasePluginsForUser(ctx, USER);

            if (!hasMore) {
                break;
            }

            expect(deleted).not.toContain("pluginInstalls:install-0");
        }

        expect(calls).toBeGreaterThan(1);
        expect(deleted.filter((entry) => entry.startsWith("pluginItems:"))).toHaveLength(8);
        expect(deleted).toContain("pluginInstalls:install-0");
    });

    it("takes several bounded calls for a large account, and leaves other people's rows alone", async () => {
        const { ctx, deleted, statements } = fakeCtx({
            pluginInstalls: [...rows("install", USER, 45), ...rows("other-install", OTHER, 1)],
            pluginInstallSlots: [...rows("slot", USER, 45), ...rows("other-slot", OTHER, 1)],
            pluginItems: [...rows("item", USER, 130), ...rows("other-item", OTHER, 2)],
        });
        let calls = 0;
        let mostStatements = 0;

        for (;;) {
            const before = statements();
            const { hasMore } = await erasePluginsForUser(ctx, USER);

            calls += 1;
            mostStatements = Math.max(mostStatements, statements() - before);

            if (!hasMore) {
                break;
            }
        }

        expect(calls).toBeGreaterThan(1);
        expect(mostStatements).toBeLessThanOrEqual(45);
        expect(deleted.filter((entry) => entry.startsWith("pluginItems:"))).toHaveLength(130);
        expect(deleted.filter((entry) => entry.startsWith("pluginInstalls:"))).toHaveLength(45);
        expect(deleted.filter((entry) => entry.startsWith("pluginInstallSlots:"))).toHaveLength(45);
        expect(deleted.some((entry) => entry.includes("other-"))).toBe(false);
    });
});

describe("account merge lists the plugin tables", () => {
    it("moves both plugin tables by their user column", () => {
        // The installs move in the merge's own step (`mergePluginInstallsPage`), so a plugin both accounts have is not installed twice.
        expect(GLOBAL_USER_COLUMNS.pluginInstalls).toEqual([]);
        expect(GLOBAL_USER_COLUMNS.pluginItems).toEqual([]);
        expect(GLOBAL_USER_COLUMNS.pluginInstallSlots).toEqual([]);
    });
});

describe("collectPluginsForExport", () => {
    it("follows installs and then links across pages, each to its end, with the size read, without hashes or other people's rows", async () => {
        const install = (id: string, userId: string) => {
            return { _id: id, contentHash: "h", installedAt: 1, pluginSlug: `p-${id}`, status: "installed", updatedAt: 2, userId, version: "1.0.0" };
        };
        const item = (id: string, userId: string) => {
            return {
                _id: id,
                contentHash: "h",
                createdAt: 3,
                entryKey: `skill:${id}`,
                installId: "i1",
                itemId: `child-${id}`,
                kind: "skill",
                state: "created",
                userId,
            };
        };
        const reader = (all: { userId: string }[]) => {
            return {
                findMany: async ({ cursor, limit, where }: { cursor: string | null; limit: number; where: { userId: string } }) => {
                    await Promise.resolve();

                    const mine = all.filter((row) => row.userId === where.userId);
                    const start = cursor === null ? 0 : Number(cursor);

                    return { continueCursor: String(start + limit), isDone: start + limit >= mine.length, page: mine.slice(start, start + limit) };
                },
            };
        };
        const ctx = {
            db: {
                pluginInstalls: reader([...Array.from({ length: 150 }, (_, index) => install(`n${String(index)}`, USER)), install("x", OTHER)]),
                pluginInstallSlots: reader([
                    ...Array.from({ length: 120 }, (_, index) => {
                        return {
                            _id: `s${String(index)}`,
                            createdAt: 4,
                            ...(index === 0 && { installId: "n0" }),
                            pluginSlug: `p-${String(index)}`,
                            userId: USER,
                        };
                    }),
                    { _id: "sx", createdAt: 4, pluginSlug: "other", userId: OTHER },
                ]),
                pluginItems: reader([...Array.from({ length: 250 }, (_, index) => item(`a${String(index)}`, USER)), item("b0", OTHER)]),
            },
        };
        const { handler } = collectPluginsForExport as unknown as {
            handler: (
                c: unknown,
                a: unknown,
            ) => Promise<{ continueCursor?: string; hasMore?: boolean; installs: object[]; items: object[]; readBytes: number; slots: object[] }>;
        };
        const installs: object[] = [];
        const items: object[] = [];
        const slots: object[] = [];
        let calls = 0;

        for (let cursor: string | undefined; ;) {
            const page = await handler(ctx, { cursor, userId: USER });

            installs.push(...page.installs);
            items.push(...page.items);
            slots.push(...page.slots);
            calls += 1;

            expect(page.readBytes).toBeGreaterThan(0);

            if (page.continueCursor === undefined) {
                break;
            }

            cursor = page.continueCursor;
        }

        expect(installs).toHaveLength(150);
        expect(items).toHaveLength(250);
        expect(slots).toHaveLength(120);
        expect(calls).toBe(2 + 3 + 2);
        expect(installs[0]).toEqual({ id: "n0", installedAt: 1, pluginSlug: "p-n0", status: "installed", updatedAt: 2, version: "1.0.0" });
        expect(items[0]).toEqual({ createdAt: 3, entryKey: "skill:a0", installId: "i1", itemId: "child-a0", kind: "skill", state: "created" });
        // A slot names the install it is bound to; an unbound one (an interrupted operation) names none.
        expect(slots[0]).toEqual({ createdAt: 4, installId: "n0", pluginSlug: "p-0", userId: USER });
        expect(slots[1]).toEqual({ createdAt: 4, installId: undefined, pluginSlug: "p-1", userId: USER });
        expect(await handler(ctx, { cursor: "s:", peek: true, userId: USER })).toMatchObject({ hasMore: true });
        expect(await handler(ctx, { cursor: "s:", peek: true, userId: "nobody" })).toMatchObject({ hasMore: false });
    });
});

describe("dropLinksOfUnlistedInstalls", () => {
    it("leaves out a link whose install was not exported, and marks the section as cut", () => {
        const section = {
            installs: [{ id: "i1" }],
            items: [
                { entryKey: "skill:a", installId: "i1" },
                { entryKey: "skill:b", installId: "guest-install" },
            ],
            truncated: false,
        };

        expect(dropLinksOfUnlistedInstalls(section)).toEqual({ installs: [{ id: "i1" }], items: [{ entryKey: "skill:a", installId: "i1" }], truncated: true });
    });

    it("keeps a slot whose install was not exported but drops the install id, and marks the section as cut", () => {
        const section = {
            installs: [{ id: "i1" }],
            items: [],
            slots: [{ installId: "i1", pluginSlug: "p-1" }, { installId: "late-install", pluginSlug: "p-2" }, { pluginSlug: "p-3" }],
            truncated: false,
        };

        expect(dropLinksOfUnlistedInstalls(section)).toEqual({
            installs: [{ id: "i1" }],
            items: [],
            slots: [{ installId: "i1", pluginSlug: "p-1" }, { pluginSlug: "p-2" }, { pluginSlug: "p-3" }],
            truncated: true,
        });
    });

    it("returns the section as it is when every link names an exported install", () => {
        const section = { installs: [{ id: "i1" }], items: [{ entryKey: "skill:a", installId: "i1" }], truncated: false };

        expect(dropLinksOfUnlistedInstalls(section)).toBe(section);
    });
});
