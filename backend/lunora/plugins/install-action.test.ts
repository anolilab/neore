/**
 * The install procedures through the real action path: the session is mocked the way the bundle tests mock it, and the
 * procedures and the internal functions they call are registered by module, so a call reaches the code, not the sign-in.
 */
import { lunoraTest } from "@lunora/testing";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi } from "../../test/registered-api";
import { schemaWithShardedTables } from "../lib/test-schema";
import { buildBundleMarkdown } from "../skills/bundle-format";
import { withPluginHeader } from "./export";
import { bodyHash, confirmationHash } from "./logic";
import { UNINSTALL_BLOCKED_CODE } from "./uninstall";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const account = vi.hoisted(() => {
    return { plan: "premium" };
});

const sessionFrom = vi.hoisted(() => async (context: { auth: { userId?: string | null } }) => {
    const { userId } = context.auth;

    return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, plan: account.plan, userId } : null;
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

const MODULES = {
    agent_threads: async () => await import("../agent/threads"),
    chat_group_functions: async () => await import("../chat/group/functions"),
    chat_group_skill_index_backfill: async () => await import("../chat/group/skill-index-backfill"),
    lib_claim_once: async () => await import("../lib/claim-once"),
    plugins_install_action: async () => await import("./install-action"),
    plugins_install_steps: async () => await import("./install-steps"),
    plugins_repair_resume: async () => await import("./repair-resume"),
    plugins_uninstall_action: async () => await import("./uninstall-action"),
    skills_bundle: async () => await import("../skills/bundle"),
    skills_create_skill: async () => await import("../skills/create-skill"),
} as const;

beforeAll(async () => {
    for (const [module, load] of Object.entries(MODULES)) {
        const exports = await load();

        for (const [name, value] of Object.entries(exports)) {
            registry.set(`${module}:${name}`, value);
        }
    }
}, 60_000);

const procedureAt = (module: keyof typeof MODULES, name: string): never => {
    const procedure = registry.get(`${module}:${name}`);

    if (!procedure) {
        throw new Error(`install-action.test: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

const OWNER = "owner-a";

const ANALYST = { description: "Analyst skill", instructions: "Be the analyst.", name: "analyst", slug: "analyst" };

/** The plugin's body: one skill. The header is added after the hash is known, since it carries that hash. */
const body = () => buildBundleMarkdown({ description: "", items: [{ key: "analyst", kind: "skill", skill: ANALYST }], name: "Daily brief" });

const pluginFile = (contentHash: string) => withPluginHeader(body(), { contentHash, slug: "daily-brief", version: "1.0.0" });

describe("plugin install action", () => {
    let harness: ReturnType<typeof lunoraTest>;
    let hash: string;

    beforeEach(async () => {
        harness = lunoraTest(schemaWithShardedTables(["skills", "skillStats", "userSkills", "skillHistory"]) as never);
        hash = await bodyHash(body());
    });

    afterEach(() => {
        harness.close();
    });

    const as = () => harness.withIdentity({ userId: OWNER } as never);
    const installs = async () =>
        await harness.run(async (context: any) => {
            const { page } = await context.db.pluginInstalls.findMany({ where: { userId: OWNER } });

            return page;
        });

    it("refuses a preview and an install of a plugin with more skills than a free account may hold", async () => {
        const slugs = ["one", "two", "three", "four", "five", "six"];
        const big = buildBundleMarkdown({
            description: "",
            items: slugs.map((slug) => {
                return { key: slug, kind: "skill" as const, skill: { ...ANALYST, name: slug, slug } };
            }),
            name: "Big",
        });
        const bigHash = await bodyHash(big);
        const markdown = withPluginHeader(big, { contentHash: bigHash, slug: "big-plugin", version: "1.0.0" });

        account.plan = "free";

        try {
            await expect(as().action(procedureAt("plugins_install_action", "previewPlugin"), { markdown } as never)).rejects.toThrow(
                "Free accounts are limited",
            );
            await expect(
                as().action(procedureAt("plugins_install_action", "installPlugin"), {
                    contentHash: await confirmationHash(bigHash, "big-plugin", "1.0.0"),
                    markdown,
                } as never),
            ).rejects.toThrow("Free accounts are limited");
            expect(await installs()).toHaveLength(0);
        } finally {
            account.plan = "premium";
        }
    });

    it("previews the file and returns a hash of its body, slug and version", async () => {
        const preview = await as().action(procedureAt("plugins_install_action", "previewPlugin"), { markdown: pluginFile(hash) } as never);

        expect(preview).toMatchObject({ contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"), pluginSlug: "daily-brief", pluginVersion: "1.0.0" });
        expect(preview).toMatchObject({ items: [expect.objectContaining({ kind: "skill", title: "analyst" })] });
    });

    it("previews what the person agrees to: a skill, a schedule, a webhook and a group's participants", async () => {
        const model = "anthropic/claude-sonnet-4.6";
        const rich = buildBundleMarkdown({
            description: "",
            items: [
                { key: "analyst", kind: "skill", skill: ANALYST },
                { key: "critic", kind: "skill", skill: { ...ANALYST, name: "critic", slug: "critic" } },
                {
                    key: "digest",
                    kind: "trigger",
                    trigger: { cronExpression: "0 9 * * 1", model, name: "Digest", timezone: "Europe/Berlin", type: "schedule" },
                },
                {
                    key: "hook",
                    kind: "trigger",
                    trigger: {
                        filters: [{ op: "equals", path: "action", value: "opened" }],
                        inputTemplate: "Summarise {{payload}}",
                        model,
                        name: "Hook",
                        systemPrompt: "Act only on opened pull requests.",
                        type: "webhook",
                    },
                },
                { group: { mode: "parallel", model, participants: ["analyst", "critic"], synthesizer: "critic", title: "Panel" }, key: "panel", kind: "group" },
            ],
            name: "Rich",
        });
        const richHash = await bodyHash(rich);
        const preview = await as().action(procedureAt("plugins_install_action", "previewPlugin"), {
            markdown: withPluginHeader(rich, { contentHash: richHash, slug: "rich", version: "1.0.0" }),
        } as never);
        const item = (key: string) => (preview as { items: Record<string, unknown>[] }).items.find((entry) => entry.key === key);

        expect(item("skill:analyst")).toMatchObject({ skill: { description: "Analyst skill", name: "analyst" } });
        expect(item("trigger:digest")).toMatchObject({ trigger: { schedule: "0 9 * * 1", timezone: "Europe/Berlin", type: "schedule" } });
        // What the trigger will run unattended: its input template, system prompt and filters.
        expect(item("trigger:hook")).toMatchObject({
            trigger: {
                filters: [expect.stringContaining("action")],
                systemPrompt: "Act only on opened pull requests.",
                task: "Summarise {{payload}}",
                type: "webhook",
            },
        });
        expect(item("group:panel")).toMatchObject({ group: { mode: "parallel", participants: ["analyst", "critic"], synthesizer: "critic" } });
    });

    it("refuses preview and install for an account that is not on the plugins allowlist, and writes nothing", async () => {
        const variables = env as { PLUGINS_ALLOWED_USERS?: string };
        const before = variables.PLUGINS_ALLOWED_USERS;

        variables.PLUGINS_ALLOWED_USERS = "someone-else";

        try {
            await expect(as().action(procedureAt("plugins_install_action", "previewPlugin"), { markdown: pluginFile(hash) } as never)).rejects.toThrow(
                "not available for this account",
            );
            await expect(
                as().action(procedureAt("plugins_install_action", "installPlugin"), {
                    contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
                    markdown: pluginFile(hash),
                } as never),
            ).rejects.toThrow("not available for this account");
            expect(await installs()).toHaveLength(0);
        } finally {
            variables.PLUGINS_ALLOWED_USERS = before;
        }
    });

    it("refuses an install whose hash is not the previewed one, and writes nothing", async () => {
        await expect(
            as().action(procedureAt("plugins_install_action", "installPlugin"), { contentHash: "c".repeat(64), markdown: pluginFile(hash) } as never),
        ).rejects.toThrow("previewed");

        expect(await installs()).toHaveLength(0);
    });

    it("refuses a file with the previewed body but another version or slug, and writes nothing", async () => {
        const previewed = await as().action(procedureAt("plugins_install_action", "previewPlugin"), { markdown: pluginFile(hash) } as never);
        const { contentHash } = previewed as { contentHash: string };

        for (const header of [
            { slug: "daily-brief", version: "9.9.9" },
            { slug: "other-brief", version: "1.0.0" },
        ]) {
            await expect(
                as().action(procedureAt("plugins_install_action", "installPlugin"), {
                    contentHash,
                    markdown: withPluginHeader(body(), { contentHash: hash, ...header }),
                } as never),
            ).rejects.toThrow("previewed");
        }

        expect(await installs()).toHaveLength(0);
        await as().action(procedureAt("plugins_install_action", "installPlugin"), { contentHash, markdown: pluginFile(hash) } as never);
        expect(await installs()).toHaveLength(1);
    });

    it("installs a plugin once, and refuses a second install of it", async () => {
        const args = { contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"), markdown: pluginFile(hash) };

        await as().action(procedureAt("plugins_install_action", "installPlugin"), args as never);

        const rows = await installs();

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ pluginSlug: "daily-brief", status: "installed" });

        const skills = await harness.run(async (context: any) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page;
        });

        expect(skills).toEqual([expect.objectContaining({ name: "analyst", pluginInstallId: rows[0]._id, source: { type: "plugin", version: "1.0.0" } })]);

        await expect(as().action(procedureAt("plugins_install_action", "installPlugin"), args as never)).rejects.toThrow("already installed");
    });

    it("keeps the install and its children, for repair, when finishing the install fails", async () => {
        const original = registry.get("plugins_install_steps:finishInstall");
        const { internalMutation } = await import("../_generated/server");
        const { v } = await import("lunorash/server");

        registry.set(
            "plugins_install_steps:finishInstall",
            internalMutation
                .input({ generation: v.number(), installId: v.string() })
                .output(v.null())
                .mutation(async () => {
                    throw new Error("finish failed");
                }),
        );

        try {
            await expect(
                as().action(procedureAt("plugins_install_action", "installPlugin"), {
                    contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
                    markdown: pluginFile(hash),
                } as never),
            ).rejects.toThrow("finish failed");
        } finally {
            registry.set("plugins_install_steps:finishInstall", original);
        }

        const rows = await installs();
        const { page: skills } = await harness.run(async (context: any) => await context.db.skills.findMany({ where: { userId: OWNER } }));

        expect(rows).toEqual([expect.objectContaining({ status: "needs-repair" })]);
        expect(skills).toHaveLength(1);
    });

    it("releases its install claim only under the claim's own claimedAt, so a stale action cannot free a newer one", async () => {
        const original = registry.get("lib_claim_once:releaseKey");
        const { internalMutation } = await import("../_generated/server");
        const { v } = await import("lunorash/server");
        const released: unknown[] = [];

        registry.set(
            "lib_claim_once:releaseKey",
            internalMutation
                .input({ claimedAt: v.optional(v.number()), key: v.string(), scope: v.string() })
                .output(v.null())
                .mutation(async ({ args }) => {
                    released.push(args);

                    return null;
                }),
        );

        try {
            await as().action(procedureAt("plugins_install_action", "installPlugin"), {
                contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
                markdown: pluginFile(hash),
            } as never);
        } finally {
            registry.set("lib_claim_once:releaseKey", original);
        }

        expect(released).toEqual([expect.objectContaining({ claimedAt: expect.any(Number), scope: "plugin-install" })]);
    });

    it("an uninstall walks the group-chat index in its own call before it takes the lease", async () => {
        const calls: string[] = [];
        const wrap = (key: string, name: string) => {
            const original = registry.get(key) as object;

            registry.set(
                key,
                Object.assign(Object.create(original), {
                    handler: async (context: unknown, args: unknown) => {
                        calls.push(name);

                        return await (original as { handler: (...a: unknown[]) => unknown }).handler(context, args);
                    },
                }),
            );

            return () => registry.set(key, original);
        };

        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
            markdown: pluginFile(hash),
        } as never);

        const restore = [wrap("chat_group_skill_index_backfill:advanceIndex", "advance"), wrap("plugins_uninstall_action:beginUninstall", "begin")];

        try {
            await as().action(procedureAt("plugins_uninstall_action", "uninstallPlugin"), { pluginSlug: "daily-brief" } as never);
        } finally {
            for (const undo of restore) {
                undo();
            }
        }

        expect(calls).toStrictEqual(["advance", "begin"]);
    });

    it("an uninstall blocked by a group chat with messages still carries the thread id and the code in the error data", async () => {
        const model = "anthropic/claude-sonnet-4.6";
        const withGroup = buildBundleMarkdown({
            description: "",
            items: [
                { key: "analyst", kind: "skill", skill: ANALYST },
                { key: "critic", kind: "skill", skill: { ...ANALYST, name: "critic", slug: "critic" } },
                { group: { mode: "parallel", model, participants: ["analyst", "critic"], title: "Panel" }, key: "panel", kind: "group" },
            ],
            name: "Grouped",
        });
        const groupedHash = await bodyHash(withGroup);

        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(groupedHash, "grouped", "1.0.0"),
            markdown: withPluginHeader(withGroup, { contentHash: groupedHash, slug: "grouped", version: "1.0.0" }),
        } as never);

        const group = await harness.run(async (context: any) => await context.db.threads.findFirst({ where: { title: "Panel", userId: OWNER } }));

        expect(group).not.toBeNull();
        await harness.run(async (context: any) => {
            await context.db.insert("messages", {
                message: { content: "hello", role: "user" },
                order: 0,
                status: "success",
                stepOrder: 0,
                text: "hello",
                threadId: group._id,
                tool: false,
                userId: OWNER,
            });
        });

        const refusal = await as()
            .action(procedureAt("plugins_uninstall_action", "uninstallPlugin"), { pluginSlug: "grouped" } as never)
            .catch((error: unknown) => error);

        expect((refusal as Error).message).toContain("has messages");
        expect((refusal as { data?: unknown }).data).toMatchObject({ code: UNINSTALL_BLOCKED_CODE, reason: "has-messages", threadId: group._id });
    });

    it("counts an uninstalled empty group chat in the removed total", async () => {
        const withGroup = buildBundleMarkdown({
            description: "",
            items: [
                { key: "analyst", kind: "skill", skill: ANALYST },
                { key: "critic", kind: "skill", skill: { ...ANALYST, name: "critic", slug: "critic" } },
                {
                    group: { mode: "parallel", model: "anthropic/claude-sonnet-4.6", participants: ["analyst", "critic"], title: "Panel" },
                    key: "panel",
                    kind: "group",
                },
            ],
            name: "Grouped",
        });
        const groupedHash = await bodyHash(withGroup);

        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(groupedHash, "grouped", "1.0.0"),
            markdown: withPluginHeader(withGroup, { contentHash: groupedHash, slug: "grouped", version: "1.0.0" }),
        } as never);

        const outcome = await as().action(procedureAt("plugins_uninstall_action", "uninstallPlugin"), { pluginSlug: "grouped" } as never);
        const group = await harness.run(async (context: any) => await context.db.threads.findFirst({ where: { title: "Panel", userId: OWNER } }));

        expect(group).toBeNull();
        expect(outcome).toMatchObject({ kept: [], removed: 3 });
    });

    it("finishes an uninstall when the group chat delete rejects after the thread is gone, and not when it rejects before", async () => {
        const withGroup = buildBundleMarkdown({
            description: "",
            items: [
                { key: "analyst", kind: "skill", skill: ANALYST },
                { key: "critic", kind: "skill", skill: { ...ANALYST, name: "critic", slug: "critic" } },
                {
                    group: { mode: "parallel", model: "anthropic/claude-sonnet-4.6", participants: ["analyst", "critic"], title: "Panel" },
                    key: "panel",
                    kind: "group",
                },
            ],
            name: "Grouped",
        });
        const groupedHash = await bodyHash(withGroup);

        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(groupedHash, "grouped", "1.0.0"),
            markdown: withPluginHeader(withGroup, { contentHash: groupedHash, slug: "grouped", version: "1.0.0" }),
        } as never);

        const remove = procedureAt("agent_threads", "deleteAllForThreadIdAsync") as { handler: (...args: unknown[]) => Promise<unknown> };
        const group = await harness.run(async (context: any) => await context.db.threads.findFirst({ where: { title: "Panel", userId: OWNER } }));
        const uninstall = async () => await as().action(procedureAt("plugins_uninstall_action", "uninstallPlugin"), { pluginSlug: "grouped" } as never);

        // The delete rejects before it changes anything: the thread is still there, so the error stands and the install stays busy.
        const before = vi.spyOn(remove, "handler").mockRejectedValueOnce(new Error("hand-off failed"));

        await expect(uninstall()).rejects.toThrow("hand-off failed");
        before.mockRestore();

        const row = await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { pluginSlug: "grouped" } }));

        // Let the lease go so the retry below can start again.
        await harness.run(async (context: any) => await context.db.patch("pluginInstalls", row._id, { leaseUntil: 1 }));

        // The delete commits and then the hand-off rejects: the claim step here removes the thread, so it is gone when the call rejects.
        const claim = registry.get("plugins_uninstall_action:claimGroup") as { handler: (...args: any[]) => Promise<unknown> };
        const realClaim = claim.handler.bind(claim);
        const claimSpy = vi.spyOn(claim, "handler").mockImplementationOnce(async (context: any, args: unknown) => {
            const claimed = await realClaim(context, args);

            await context.db.delete("threads", group._id);

            return claimed;
        });
        const after = vi.spyOn(remove, "handler").mockRejectedValueOnce(new Error("hand-off failed"));

        try {
            expect(await uninstall()).toMatchObject({ kept: [], removed: 3 });
        } finally {
            after.mockRestore();
            claimSpy.mockRestore();
        }

        expect(await harness.run(async (context: any) => await context.db.pluginInstalls.findFirst({ where: { pluginSlug: "grouped" } }))).toBeNull();
    }, 30_000);

    it("refuses a preview of a plugin that holds an entry install would refuse", async () => {
        const blocked = buildBundleMarkdown({
            description: "",
            items: [{ key: "t", kind: "trigger", trigger: { model: "no-such-model", name: "On PR", type: "webhook" } }],
            name: "Blocked",
        });
        const blockedHash = await bodyHash(blocked);

        await expect(
            as().action(procedureAt("plugins_install_action", "previewPlugin"), {
                markdown: withPluginHeader(blocked, { contentHash: blockedHash, slug: "blocked", version: "1.0.0" }),
            } as never),
        ).rejects.toThrow("not available");
    });

    it("reports the import's own error, and keeps the install for repair, when the cleanup fails too", async () => {
        const originalCreate = registry.get("skills_create_skill:createPluginSkill");
        const originalDelete = registry.get("plugins_install_steps:deleteInstall");
        const { internalMutation } = await import("../_generated/server");
        const { v } = await import("lunorash/server");

        registry.set(
            "skills_create_skill:createPluginSkill",
            internalMutation
                .input({ generation: v.optional(v.number()) })
                .output(v.null())
                .mutation(async () => {
                    throw new Error("create exploded");
                }),
        );
        registry.set(
            "plugins_install_steps:deleteInstall",
            internalMutation
                .input({ generation: v.number(), installId: v.string() })
                .output(v.null())
                .mutation(async () => {
                    throw new Error("cleanup exploded");
                }),
        );

        try {
            await expect(
                as().action(procedureAt("plugins_install_action", "installPlugin"), {
                    contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
                    markdown: pluginFile(hash),
                } as never),
            ).rejects.toThrow("create exploded");
        } finally {
            registry.set("skills_create_skill:createPluginSkill", originalCreate);
            registry.set("plugins_install_steps:deleteInstall", originalDelete);
        }

        expect(await installs()).toEqual([expect.objectContaining({ status: "needs-repair" })]);
    });
});
