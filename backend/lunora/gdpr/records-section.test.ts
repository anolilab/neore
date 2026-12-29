/**
 * One stored section of the export's records (`gdpr/records-section.ts`), against the real collectors: the person's own rows and no
 * one else's, every page of them, only the fields each collector names, a section cut at its bytes share, and an object that
 * is deleted again when the run stopped.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
    collectApiKeysForExport,
    collectOrganizationInvitationsForExport,
    collectSignUpInvitationsForExport,
    collectTeamMembershipsForExport,
} from "../auth/gdpr";
import { collectAuditLogForExport } from "../admin/gdpr";
import { browserExportPrefix } from "../browser/export-pages";
import { collectChatImportJobsForExport } from "../chat-import/gdpr";
import { collectMemoryCleanupsForExport } from "../memory/gdpr";
import { collectMessengerResetsForExport } from "../messenger/gdpr";
import { collectSkillInvocationsForExport } from "../skills/gdpr";
import { collectPageInvitesAcceptedForExport, collectPageInvitesSentForExport } from "../pages/gdpr";
import { collectProjectNoteGrantsForExport } from "../project-notes/gdpr";
import { collectThreadVariablesForExport, collectUserVariableDefaultsForExport } from "../prompts/gdpr";
import schema from "../schema";
import { collectSystemPromptPresetsForExport } from "../system-prompts/gdpr";
import { RECORD_PAGE_ROWS, type RecordSection, recordsExportKey } from "./records-export";
import { storeRecordsExportSection } from "./records-section";

type Handler = { handler: (ctx: unknown, args: unknown) => Promise<unknown> };
type Stored = { cut: boolean; rows: Record<string, any>[] };

const byText = (a: string, b: string): number => a.localeCompare(b);

const USER = "user-reader";
const OTHER = "user-other";
const RUN = "request-1:instance-1";

const COLLECTORS: Record<string, unknown> = {
    collectApiKeysForExport,
    collectAuditLogForExport,
    collectChatImportJobsForExport,
    collectMemoryCleanupsForExport,
    collectMessengerResetsForExport,
    collectOrganizationInvitationsForExport,
    collectPageInvitesAcceptedForExport,
    collectPageInvitesSentForExport,
    collectProjectNoteGrantsForExport,
    collectSignUpInvitationsForExport,
    collectSkillInvocationsForExport,
    collectSystemPromptPresetsForExport,
    collectTeamMembershipsForExport,
    collectThreadVariablesForExport,
    collectUserVariableDefaultsForExport,
};

let harness: ReturnType<typeof lunoraTest>;
let objects: Map<string, string>;
/** The answers of the run-stopped checks, in turn; `false` once they are used up. */
let stops: boolean[];

beforeEach(() => {
    harness = lunoraTest(schema as never);
    objects = new Map();
    stops = [];
});

afterEach(() => {
    harness.close();
});

const contextOf = () => {
    return {
        runQuery: async (reference: { __lunoraRef?: string }, args: Record<string, unknown>) => {
            if ("runKey" in args) {
                return stops.shift() ?? false;
            }

            const name = Object.keys(COLLECTORS).find((candidate) => String(reference.__lunoraRef).includes(candidate));

            return await harness.run(async (ctx: any) => await ctx.runQuery(COLLECTORS[name ?? ""] as never, args as never));
        },
        storage: {
            delete: async (key: string) => objects.delete(key),
            store: async (key: string, blob: Blob) => {
                objects.set(key, await blob.text());
            },
        },
    };
};

const keyOf = (section: RecordSection, user = USER): string => recordsExportKey(browserExportPrefix(user, RUN), section);

const store = async (section: string, key = keyOf(section as RecordSection)) =>
    await (storeRecordsExportSection as unknown as Handler).handler(contextOf(), { key, runKey: RUN, section, userId: USER });

const stored = (section: RecordSection): Stored => JSON.parse(objects.get(keyOf(section)) ?? '{"cut":false,"rows":[]}') as Stored;

const insertPreset = async (userId: string, name: string, prompt = "Be brief.", extra: Record<string, unknown> = {}): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("systemPromptPresets", { createdAt: 1, name, prompt, updatedAt: 2, userId, ...extra });
    });
};

describe("the system prompt presets section", () => {
    it("stores the person's own presets, every one of more than a page and more than 25, and no one else's", async () => {
        for (let index = 0; index < 30; index += 1) {
            await insertPreset(USER, `preset-${String(index)}`);
        }

        await insertPreset(OTHER, "other-persons-preset", "OTHER-PERSON-SENTINEL");

        await expect(store("systemPromptPresets")).resolves.toStrictEqual({ stored: true });

        const { cut, rows } = stored("systemPromptPresets");

        expect(30).toBeGreaterThan(RECORD_PAGE_ROWS * 4);
        expect(cut).toBe(false);
        expect(rows.map((row) => String(row["name"])).toSorted(byText)).toStrictEqual(
            Array.from({ length: 30 }, (_unused, index) => `preset-${String(index)}`).toSorted(byText),
        );
        expect(objects.get(keyOf("systemPromptPresets"))).not.toContain("OTHER-PERSON-SENTINEL");
    });

    it("exports the fields it names and no others, and a long prompt cut to its share with the row saying so", async () => {
        await insertPreset(USER, "Legal", "L".repeat(500_000), { description: "for contracts", modelId: "some-model", organizationId: "org-1" });

        await store("systemPromptPresets");

        const [row] = stored("systemPromptPresets").rows;

        expect(Object.keys(row!).toSorted(byText)).toStrictEqual([
            "createdAt",
            "description",
            "id",
            "modelId",
            "name",
            "organizationId",
            "prompt",
            "truncated",
            "updatedAt",
        ]);
        expect(row).toMatchObject({ description: "for contracts", modelId: "some-model", name: "Legal", organizationId: "org-1", truncated: ["prompt"] });
        expect(String(row!["prompt"]).length).toBeLessThan(120_000);
        expect(objects.get(keyOf("systemPromptPresets"))).not.toContain(USER);
    });

    it("cuts the section at its share of the file and says so", async () => {
        for (let index = 0; index < 25; index += 1) {
            await insertPreset(USER, `big-${String(index)}`, "p".repeat(90_000));
        }

        await store("systemPromptPresets");

        const { cut, rows } = stored("systemPromptPresets");

        expect(cut).toBe(true);
        expect(rows.length).toBeGreaterThan(15);
        expect(rows.length).toBeLessThan(25);
    });

    it("stores nothing for a person with none", async () => {
        await insertPreset(OTHER, "other-persons-preset");

        await expect(store("systemPromptPresets")).resolves.toStrictEqual({ stored: false });
        expect([...objects.keys()]).toStrictEqual([]);
    });
});

describe("the thread variables section", () => {
    it("stores the values typed into the person's chats, never an admin's marks, and cuts a very long list", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("threadVariables", {
                threadId: "chat-1",
                updatedAt: 5,
                userId: USER,
                variables: [{ name: "client", value: "Ada Lovelace" }],
                variablesByImpersonator: ["ADMIN-MARK-SENTINEL"],
            });
            await ctx.db.insert("threadVariables", {
                threadId: "chat-2",
                updatedAt: 6,
                userId: USER,
                variables: Array.from({ length: 150 }, (_unused, index) => {
                    return { name: `v_${String(index)}`, value: "x".repeat(20_000) };
                }),
            });
            await ctx.db.insert("threadVariables", {
                threadId: "chat-3",
                updatedAt: 7,
                userId: OTHER,
                variables: [{ name: "client", value: "OTHER-PERSON-SENTINEL" }],
            });
        });

        await expect(store("threadVariables")).resolves.toStrictEqual({ stored: true });

        const { rows } = stored("threadVariables");
        const text = objects.get(keyOf("threadVariables")) ?? "";

        expect(rows.map((row) => row["threadId"]).toSorted(byText)).toStrictEqual(["chat-1", "chat-2"]);
        expect(rows.find((row) => row["threadId"] === "chat-1")).toStrictEqual({
            threadId: "chat-1",
            updatedAt: 5,
            variables: [{ name: "client", value: "Ada Lovelace" }],
        });
        expect(rows.find((row) => row["threadId"] === "chat-2")).toMatchObject({ truncated: ["variables"] });
        // Every entry is still there, each value cut to the same share: the row's own bytes were the only limit.
        expect(rows.find((row) => row["threadId"] === "chat-2")?.["variables"]).toHaveLength(150);
        expect(text).not.toContain("ADMIN-MARK-SENTINEL");
        expect(text).not.toContain("OTHER-PERSON-SENTINEL");
        expect(text).not.toContain(USER);
    });
});

describe("the thread variables section and values that fit", () => {
    it("keeps whole a hundred values of 300 characters, and one of 5,000 beside 29 short ones, with nothing marked as cut", async () => {
        const hundred = Array.from({ length: 100 }, (_unused, index) => {
            return { name: `v_${String(index)}`, value: "v".repeat(300) };
        });
        const mixed = [
            ...Array.from({ length: 29 }, (_unused, index) => {
                return { name: `s_${String(index)}`, value: "short" };
            }),
            { name: "long", value: "L".repeat(5000) },
        ];

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("threadVariables", { threadId: "chat-hundred", updatedAt: 1, userId: USER, variables: hundred });
            await ctx.db.insert("threadVariables", { threadId: "chat-mixed", updatedAt: 2, userId: USER, variables: mixed });
        });
        await store("threadVariables");

        const { rows } = stored("threadVariables");

        expect(rows.find((row) => row["threadId"] === "chat-hundred")).toStrictEqual({ threadId: "chat-hundred", updatedAt: 1, variables: hundred });
        expect(rows.find((row) => row["threadId"] === "chat-mixed")).toStrictEqual({ threadId: "chat-mixed", updatedAt: 2, variables: mixed });
    });
});

describe("the default variables section", () => {
    it("stores the person's defaults for every space, never the write id or an admin's marks, and no one else's", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("userVariableDefaults", {
                updatedAt: 1,
                userId: USER,
                variables: [{ name: "brand", value: "Acme" }],
                variablesByImpersonator: ["ADMIN-MARK-SENTINEL"],
                writeId: "WRITE-ID-SENTINEL",
            });
            await ctx.db.insert("userVariableDefaults", {
                organizationId: "org-1",
                updatedAt: 2,
                userId: USER,
                variables: [{ name: "brand", value: "Acme Org" }],
            });
            await ctx.db.insert("userVariableDefaults", { updatedAt: 3, userId: OTHER, variables: [{ name: "brand", value: "OTHER-PERSON-SENTINEL" }] });
        });

        await expect(store("userVariableDefaults")).resolves.toStrictEqual({ stored: true });

        const { rows } = stored("userVariableDefaults");
        const text = objects.get(keyOf("userVariableDefaults")) ?? "";

        expect(rows).toHaveLength(2);
        expect(rows).toContainEqual({ updatedAt: 1, variables: [{ name: "brand", value: "Acme" }] });
        expect(rows).toContainEqual({ organizationId: "org-1", updatedAt: 2, variables: [{ name: "brand", value: "Acme Org" }] });

        for (const sentinel of ["ADMIN-MARK-SENTINEL", "WRITE-ID-SENTINEL", "OTHER-PERSON-SENTINEL", USER]) {
            expect(text).not.toContain(sentinel);
        }
    });
});

describe("storing a section", () => {
    it("refuses a key outside the person's own export prefix, before it reads or stores anything", async () => {
        await insertPreset(USER, "mine");

        await expect(store("systemPromptPresets", keyOf("systemPromptPresets", OTHER))).rejects.toThrow("own export prefix");
        expect([...objects.keys()]).toStrictEqual([]);
    });

    it("refuses a section it does not know", async () => {
        await expect(store("apikey")).rejects.toThrow("Unknown export section");
    });

    it("stores nothing once the run has stopped, and deletes its object again when the run stopped during the write", async () => {
        await insertPreset(USER, "mine");

        stops = [true];
        await expect(store("systemPromptPresets")).rejects.toThrow("The export has stopped");
        expect([...objects.keys()]).toStrictEqual([]);

        stops = [false, true];
        await expect(store("systemPromptPresets")).rejects.toThrow("The export has stopped");
        expect([...objects.keys()]).toStrictEqual([]);
    });
});

describe("the identity sections", () => {
    /** The person's account, with an address as a person types one: the invitations are matched on it trimmed and in lower case. */
    const insertAccount = async (emailVerified = true): Promise<void> => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert(
                "user",
                { _id: USER, createdAt: 1, email: " Dana@Example.com ", emailVerified, name: "Dana", updatedAt: 1 },
                { allowExplicitId: true },
            );
        });
    };

    const text = (section: RecordSection): string => objects.get(keyOf(section)) ?? "";

    it("stores the API keys' metadata, every key of more than a page, and never a key, its start or anything free-form", async () => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 30; index += 1) {
                await ctx.db.insert("apikey", {
                    configId: "CONFIG-SENTINEL",
                    createdAt: 1,
                    enabled: true,
                    key: `KEY-SECRET-SENTINEL-${String(index)}`,
                    metadata: "METADATA-SENTINEL",
                    name: `key ${String(index)}`,
                    permissions: '{"chat":["read"]}',
                    prefix: "neo_",
                    referenceId: USER,
                    requestCount: index,
                    start: "START-SENTINEL",
                    updatedAt: 2,
                });
            }

            await ctx.db.insert("apikey", {
                configId: "c",
                createdAt: 1,
                key: "OTHER-PERSON-KEY-SENTINEL",
                name: "OTHER-PERSON-SENTINEL",
                referenceId: OTHER,
                updatedAt: 1,
            });
        });

        await expect(store("apiKeys")).resolves.toStrictEqual({ stored: true });

        const { cut, rows } = stored("apiKeys");

        expect(cut).toBe(false);
        expect(rows).toHaveLength(30);
        expect(new Set(rows.map((row) => row["id"])).size).toBe(30);
        expect(rows[0]).toMatchObject({ createdAt: 1, enabled: true, permissions: '{"chat":["read"]}', prefix: "neo_", updatedAt: 2 });

        for (const row of rows) {
            expect(
                Object.keys(row).every((key) => ["createdAt", "enabled", "id", "name", "permissions", "prefix", "requestCount", "updatedAt"].includes(key)),
            ).toBe(true);
        }

        for (const sentinel of ["KEY-SECRET-SENTINEL", "START-SENTINEL", "METADATA-SENTINEL", "CONFIG-SENTINEL", "OTHER-PERSON", USER]) {
            expect(text("apiKeys")).not.toContain(sentinel);
        }
    });

    it("stores the person's team memberships, and neither the membership key nor anyone else's", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("teamMember", { createdAt: 5, membershipKey: "MEMBERSHIP-KEY-SENTINEL", role: "admin", teamId: "team-1", userId: USER });
            await ctx.db.insert("teamMember", { createdAt: 6, role: "member", teamId: "team-1", userId: OTHER });
        });

        await store("teamMemberships");

        const { rows } = stored("teamMemberships");

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ createdAt: 5, role: "admin", teamId: "team-1" });
        expect(Object.keys(rows[0]!).toSorted(byText)).toStrictEqual(["createdAt", "id", "role", "teamId"]);
        expect(text("teamMemberships")).not.toContain("MEMBERSHIP-KEY-SENTINEL");
        expect(text("teamMemberships")).not.toContain(OTHER);
    });

    it("stores the organization invitations sent to the person's address, matched as the erasure matches them, without who sent them or the address", async () => {
        await insertAccount();
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("invitation", {
                createdAt: 1,
                email: "dana@example.com",
                expiresAt: 9,
                inviterId: "INVITER-SENTINEL",
                organizationId: "org-1",
                role: "member",
                status: "pending",
                teamId: "team-9",
            });
            await ctx.db.insert("invitation", {
                createdAt: 2,
                email: "other@example.com",
                expiresAt: 9,
                inviterId: "x",
                organizationId: "org-1",
                status: "pending",
            });
            await ctx.db.insert("invitation", {
                createdAt: 3,
                email: "third-party@example.com",
                expiresAt: 9,
                inviterId: USER,
                organizationId: "org-2",
                status: "pending",
            });
        });

        await expect(store("organizationInvitations")).resolves.toStrictEqual({ stored: true });

        const { rows } = stored("organizationInvitations");

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ createdAt: 1, expiresAt: 9, organizationId: "org-1", role: "member", status: "pending", teamId: "team-9" });

        // The one the person sent names someone else's address, and the one received names the sender: neither is exported.
        for (const sentinel of ["INVITER-SENTINEL", "dana@example.com", "other@example.com", "third-party@example.com", "org-2", USER]) {
            expect(text("organizationInvitations").toLowerCase()).not.toContain(sentinel.toLowerCase());
        }
    });

    it("stores the sign-up invitations sent to the person's address, without the token or who sent them", async () => {
        await insertAccount();
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("signUpInvitation", {
                acceptedAt: 7,
                createdAt: 1,
                email: "dana@example.com",
                expiresAt: 9,
                invitedBy: "INVITER-SENTINEL",
                tokenHash: "TOKEN-SENTINEL",
            });
            await ctx.db.insert("signUpInvitation", {
                createdAt: 1,
                email: "other@example.com",
                expiresAt: 9,
                invitedBy: USER,
                tokenHash: "OTHER-TOKEN-SENTINEL",
            });
        });

        await store("signUpInvitations");

        const { rows } = stored("signUpInvitations");

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ acceptedAt: 7, createdAt: 1, expiresAt: 9 });

        for (const sentinel of ["INVITER-SENTINEL", "TOKEN-SENTINEL", "dana@example.com", "other@example.com"]) {
            expect(text("signUpInvitations")).not.toContain(sentinel);
        }
    });

    it("stores no invitation for an account whose address was never confirmed, whoever it was sent to", async () => {
        await insertAccount(false);
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("invitation", {
                createdAt: 1,
                email: "dana@example.com",
                expiresAt: 9,
                inviterId: "x",
                organizationId: "org-1",
                role: "admin",
                status: "pending",
            });
            await ctx.db.insert("signUpInvitation", { createdAt: 1, email: "dana@example.com", expiresAt: 9, invitedBy: "x", tokenHash: "TOKEN-SENTINEL" });
        });

        await expect(store("organizationInvitations")).resolves.toStrictEqual({ stored: false });
        await expect(store("signUpInvitations")).resolves.toStrictEqual({ stored: false });
    });

    it("stores nothing for an account with no address, and for one that does not exist", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("invitation", { createdAt: 1, email: "", expiresAt: 9, inviterId: "x", organizationId: "org-1", status: "pending" });
        });

        await expect(store("organizationInvitations")).resolves.toStrictEqual({ stored: false });
        await expect(store("signUpInvitations")).resolves.toStrictEqual({ stored: false });
    });

    it("stores the page invites the person made and the ones they accepted, each without the other side, the owner or the token", async () => {
        const pageId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("pages", {
                    content: "c",
                    contentRevision: 0,
                    createdAt: 1,
                    order: 1,
                    revision: 0,
                    searchText: "c",
                    title: "P",
                    updatedAt: 1,
                    userId: USER,
                }),
        );

        await harness.run(async (ctx: any) => {
            // Made by the person; accepted by someone else.
            await ctx.db.insert("pageInvites", {
                acceptedAt: 5,
                acceptedBy: "ACCEPTOR-SENTINEL",
                createdAt: 1,
                expiresAt: 9,
                ownerId: "OWNER-SENTINEL",
                pageId,
                permission: "write",
                status: "accepted",
                tokenHash: "TOKEN-SENTINEL",
                userId: USER,
            });
            // Made by someone else; accepted by the person.
            await ctx.db.insert("pageInvites", {
                acceptedAs: "ACCEPTED-AS-SENTINEL",
                acceptedAt: 6,
                acceptedBy: USER,
                createdAt: 2,
                expiresAt: 9,
                ownerId: OTHER,
                pageId,
                permission: "read",
                status: "accepted",
                tokenHash: "OTHER-TOKEN-SENTINEL",
                userId: "INVITER-SENTINEL",
            });
            // Neither made nor accepted by the person.
            await ctx.db.insert("pageInvites", {
                createdAt: 3,
                expiresAt: 9,
                pageId,
                permission: "read",
                status: "pending",
                tokenHash: "STRANGER-TOKEN-SENTINEL",
                userId: OTHER,
            });
        });

        await store("pageInvitesSent");
        await store("pageInvitesAccepted");

        const sent = stored("pageInvitesSent").rows;
        const accepted = stored("pageInvitesAccepted").rows;

        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ acceptedAt: 5, createdAt: 1, expiresAt: 9, pageId, permission: "write", status: "accepted" });
        expect(accepted).toHaveLength(1);
        expect(accepted[0]).toMatchObject({ acceptedAt: 6, createdAt: 2, expiresAt: 9, pageId, permission: "read", status: "accepted" });

        for (const section of ["pageInvitesSent", "pageInvitesAccepted"] as const) {
            for (const sentinel of ["ACCEPTOR-SENTINEL", "OWNER-SENTINEL", "TOKEN-SENTINEL", "ACCEPTED-AS-SENTINEL", "INVITER-SENTINEL", OTHER, USER]) {
                expect(text(section)).not.toContain(sentinel);
            }
        }
    });
});

describe("the run-log sections", () => {
    const text = (section: RecordSection): string => objects.get(keyOf(section)) ?? "";
    const SKILL = "skill-1";

    it("stores the person's chat-import runs, every one of more than a page, without the stored file's key or the run id, and cuts a very long error", async () => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 14; index += 1) {
                await ctx.db.insert("chatImportJobs", {
                    createdAt: index,
                    errorMessage: index === 0 ? "e".repeat(20_000) : undefined,
                    importedConversations: index,
                    provider: "chatgpt",
                    r2Key: "R2-KEY-SENTINEL",
                    runId: "RUN-ID-SENTINEL",
                    status: "completed",
                    totalConversations: 20,
                    userId: USER,
                });
            }

            await ctx.db.insert("chatImportJobs", {
                createdAt: 1,
                importedConversations: 1,
                provider: "claude",
                status: "failed",
                totalConversations: 1,
                userId: OTHER,
            });
        });

        await expect(store("chatImportJobs")).resolves.toStrictEqual({ stored: true });

        const { cut, rows } = stored("chatImportJobs");

        expect(cut).toBe(false);
        expect(rows).toHaveLength(14);
        expect(new Set(rows.map((row) => row["id"])).size).toBe(14);
        expect(rows.every((row) => row["provider"] === "chatgpt")).toBe(true);
        expect(rows.filter((row) => row["truncated"] !== undefined)).toHaveLength(1);
        expect(String(rows.find((row) => row["truncated"] !== undefined)?.["errorMessage"]).length).toBeLessThan(5000);

        for (const row of rows) {
            expect(
                Object.keys(row).every((key) =>
                    ["createdAt", "errorMessage", "id", "importedConversations", "provider", "status", "totalConversations", "truncated"].includes(key),
                ),
            ).toBe(true);
        }

        for (const sentinel of ["R2-KEY-SENTINEL", "RUN-ID-SENTINEL", USER, OTHER]) {
            expect(text("chatImportJobs")).not.toContain(sentinel);
        }
    });

    it("stores the person's pending memory clean-ups without the memory, vector or ids they name, and no one else's", async () => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 14; index += 1) {
                await ctx.db.insert("memoryCleanups", {
                    attempts: index,
                    dueAt: 10 + index,
                    embeddingId: "EMBEDDING-SENTINEL",
                    ids: ["IDS-SENTINEL"],
                    kind: "digests",
                    memoryId: "MEMORY-SENTINEL",
                    userId: USER,
                });
            }

            await ctx.db.insert("memoryCleanups", { dueAt: 1, kind: "vector", memoryId: "OTHER-MEMORY-SENTINEL", userId: OTHER });
        });

        await expect(store("memoryCleanups")).resolves.toStrictEqual({ stored: true });

        const { rows } = stored("memoryCleanups");

        expect(rows).toHaveLength(14);
        expect(rows[0]).toMatchObject({ kind: "digests" });

        for (const sentinel of ["EMBEDDING-SENTINEL", "IDS-SENTINEL", "MEMORY-SENTINEL", USER]) {
            expect(text("memoryCleanups")).not.toContain(sentinel);
        }
    });

    it("stores the person's messenger connections still being detached, and no one else's", async () => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 14; index += 1) {
                await ctx.db.insert("messengerClearings", { attemptedAt: index, connectionId: `connection-${String(index)}`, userId: USER });
            }

            await ctx.db.insert("messengerClearings", { attemptedAt: 1, connectionId: "OTHER-CONNECTION-SENTINEL", userId: OTHER });
        });

        await expect(store("messengerResets")).resolves.toStrictEqual({ stored: true });

        const { rows } = stored("messengerResets");

        expect(rows).toHaveLength(14);
        expect(rows.map((row) => String(row["connectionId"])).toSorted(byText)).toStrictEqual(
            Array.from({ length: 14 }, (_unused, index) => `connection-${String(index)}`).toSorted(byText),
        );
        expect(text("messengerResets")).not.toContain("OTHER-CONNECTION-SENTINEL");
    });

    it("stores the log of skills run in the person's chats, parameters whole while they fit and left out, and said so, when they do not", async () => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 14; index += 1) {
                await ctx.db.insert("skillInvocations", {
                    createdAt: index,
                    parameters: index === 0 ? { text: "p".repeat(100_000) } : { topic: `topic-${String(index)}` },
                    skillId: SKILL,
                    status: "success",
                    threadId: `thread-${String(index)}`,
                    trigger: "chat",
                    userId: USER,
                });
            }

            await ctx.db.insert("skillInvocations", {
                createdAt: 1,
                parameters: { topic: "OTHER-PARAMETERS-SENTINEL" },
                skillId: SKILL,
                status: "success",
                threadId: "OTHER-THREAD-SENTINEL",
                trigger: "chat",
                userId: OTHER,
            });
        });

        await expect(store("skillInvocations")).resolves.toStrictEqual({ stored: true });

        const { rows } = stored("skillInvocations");

        expect(rows).toHaveLength(14);
        expect(rows.filter((row) => row["truncated"] !== undefined)).toHaveLength(1);
        expect(rows.find((row) => row["truncated"] !== undefined)?.["parameters"]).toBeUndefined();
        expect(rows.find((row) => row["truncated"] !== undefined)?.["truncated"]).toStrictEqual(["parameters"]);
        expect(rows.filter((row) => row["parameters"] !== undefined)).toHaveLength(13);
        expect(text("skillInvocations")).not.toContain("OTHER-");
    });
});

describe("the audit-line and note-grant sections", () => {
    const text = (section: RecordSection): string => objects.get(keyOf(section)) ?? "";

    it("stores the entries about the person, as the one acted on and as the administrator, without another person's id, address, request address or details", async () => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 8; index += 1) {
                await ctx.db.insert("auditLog", {
                    action: "ban_user",
                    adminEmail: "ADMIN-EMAIL-SENTINEL@example.com",
                    adminId: "ADMIN-ID-SENTINEL",
                    details: JSON.stringify({ reason: "DETAILS-SENTINEL" }),
                    ipAddress: "203.0.113.9",
                    targetUserEmail: "TARGET-EMAIL-SENTINEL@example.com",
                    targetUserId: USER,
                    timestamp: 1000 + index,
                });
            }

            for (let index = 0; index < 7; index += 1) {
                await ctx.db.insert("auditLog", {
                    action: "unban_user",
                    adminEmail: "OWN-ADDRESS-SENTINEL@example.com",
                    adminId: USER,
                    details: JSON.stringify({ reason: "OTHER-DETAILS-SENTINEL" }),
                    ipAddress: "198.51.100.7",
                    targetUserEmail: "OTHER-TARGET-EMAIL-SENTINEL@example.com",
                    targetUserId: OTHER,
                    timestamp: 2000 + index,
                });
            }

            await ctx.db.insert("auditLog", {
                action: "set_role",
                adminEmail: "x@example.com",
                adminId: "user-third",
                targetUserId: "user-fourth",
                timestamp: 5,
            });
        });

        await expect(store("auditLog")).resolves.toStrictEqual({ stored: true });

        const { cut, rows } = stored("auditLog");
        const targets = rows.filter((row) => row["role"] === "target");
        const actors = rows.filter((row) => row["role"] === "actor");

        expect(cut).toBe(false);
        expect(rows).toHaveLength(15);
        expect(targets).toHaveLength(8);
        expect(targets.every((row) => row["action"] === "ban_user")).toBe(true);
        expect(actors).toHaveLength(7);
        expect(actors.every((row) => row["action"] === "unban_user" && row["ipAddress"] === "198.51.100.7")).toBe(true);

        for (const row of targets) {
            expect(Object.keys(row).toSorted(byText)).toStrictEqual(["action", "id", "role", "timestamp"]);
        }

        for (const row of actors) {
            expect(Object.keys(row).toSorted(byText)).toStrictEqual(["action", "id", "ipAddress", "role", "timestamp"]);
        }

        for (const sentinel of [
            "ADMIN-EMAIL-SENTINEL",
            "ADMIN-ID-SENTINEL",
            "DETAILS-SENTINEL",
            "203.0.113.9",
            "TARGET-EMAIL-SENTINEL",
            "OWN-ADDRESS-SENTINEL",
            OTHER,
            "user-third",
            "user-fourth",
            "set_role",
        ]) {
            expect(text("auditLog")).not.toContain(sentinel);
        }
    });

    it("stores what the person set and was given for a project's notes, without the other person's id and without a grant that hides a project from them", async () => {
        await harness.run(async (ctx: any) => {
            const project = async (title: string) => await ctx.db.insert("projects", { createdAt: 1, title, userId: OTHER });

            // The person owns 7 projects and set a level for another person in each (one of them `hidden`, which is theirs to set).
            for (let index = 0; index < 7; index += 1) {
                await ctx.db.insert("projectNoteGrants", {
                    level: index === 0 ? "hidden" : "read",
                    memberId: "MEMBER-ID-SENTINEL",
                    organizationId: "org-1",
                    ownerId: USER,
                    projectId: await project(`own-${String(index)}`),
                    updatedAt: index,
                    userId: "GRANTEE-ID-SENTINEL",
                });
            }

            // Another owner gave the person 6 levels, and hid a project from them.
            for (let index = 0; index < 6; index += 1) {
                await ctx.db.insert("projectNoteGrants", {
                    level: index % 2 === 0 ? "edit" : "suggest",
                    memberId: "m-1",
                    organizationId: "org-1",
                    ownerId: OTHER,
                    projectId: await project(`given-${String(index)}`),
                    updatedAt: index,
                    userId: USER,
                });
            }

            await ctx.db.insert("projectNoteGrants", {
                level: "hidden",
                memberId: "m-1",
                organizationId: "org-1",
                ownerId: OTHER,
                projectId: await project("HIDDEN-PROJECT-SENTINEL"),
                updatedAt: 9,
                userId: USER,
            });

            await ctx.db.insert("projectNoteGrants", {
                level: "read",
                memberId: "m-2",
                organizationId: "org-1",
                ownerId: OTHER,
                projectId: await project("NOT-THE-PERSON-SENTINEL"),
                updatedAt: 1,
                userId: "user-third",
            });
        });

        await expect(store("projectNotesAccess")).resolves.toStrictEqual({ stored: true });

        const { cut, rows } = stored("projectNotesAccess");

        expect(cut).toBe(false);
        expect(rows).toHaveLength(13);
        expect(rows.filter((row) => row["role"] === "owner")).toHaveLength(7);
        expect(rows.filter((row) => row["role"] === "member")).toHaveLength(6);
        expect(rows.filter((row) => row["role"] === "member").every((row) => row["level"] !== "hidden")).toBe(true);

        for (const row of rows) {
            expect(Object.keys(row).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["id", "level", "organizationId", "projectId", "role", "updatedAt"]);
        }

        for (const sentinel of ["MEMBER-ID-SENTINEL", "GRANTEE-ID-SENTINEL", "user-third", OTHER, USER]) {
            expect(text("projectNotesAccess")).not.toContain(sentinel);
        }
    });
});
