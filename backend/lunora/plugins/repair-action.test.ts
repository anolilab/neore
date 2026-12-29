/**
 * Repair through the real action path: an install is made, a child is lost as a crash would lose it, and repair takes the
 * file again and creates the child back.
 */
import { lunoraTest } from "@lunora/testing";
import { isSelectableTextModel, MODEL_REGISTRY } from "@neore/ai/models";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { env as workerEnv } from "cloudflare:workers";

import { registeredApi } from "../../test/registered-api";
import { schemaWithShardedTables } from "../lib/test-schema";
import { buildBundleMarkdown } from "../skills/bundle-format";
import { withPluginHeader } from "./export";
import { triggerRowHash } from "./entry-hash";
import { bodyHash, confirmationHash } from "./logic";
import { signedIn } from "../../test/signed-in";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

// The route table is `.global()` (D1), which the harness cannot store; routing is not under test here.
vi.mock("../lib/shard-routes", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/shard-routes")>()),
        deleteShardRoute: async () => undefined,
        setShardRoute: async () => undefined,
    };
});

const sessionFrom = vi.hoisted(() => async (context: { auth: { userId?: string | null } }) => {
    const { userId } = context.auth;

    return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, plan: "premium", userId } : null;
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
    auth_sign_in_check: async () => await import("../auth/sign-in-check"),
    lib_claim_once: async () => await import("../lib/claim-once"),
    plugins_install_action: async () => await import("./install-action"),
    plugins_install_steps: async () => await import("./install-steps"),
    plugins_repair_resume: async () => await import("./repair-resume"),
    skills_bundle: async () => await import("../skills/bundle"),
    skills_create_skill: async () => await import("../skills/create-skill"),
    triggers_functions: async () => await import("../triggers/functions"),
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
        throw new Error(`repair-action.test: ${module}.${name} is not exported`);
    }

    return procedure as never;
};

const MODEL = MODEL_REGISTRY.find((definition) => isSelectableTextModel(definition))!.id;
const OWNER = "owner-a";
const ANALYST = { description: "Analyst skill", instructions: "Be the analyst.", name: "analyst", slug: "analyst" };

const body = () => buildBundleMarkdown({ description: "", items: [{ key: "analyst", kind: "skill", skill: ANALYST }], name: "Daily brief" });
const pluginFile = (contentHash: string) => withPluginHeader(body(), { contentHash, slug: "daily-brief", version: "1.0.0" });

describe("repair through the action", () => {
    let harness: ReturnType<typeof lunoraTest>;
    let hash: string;

    beforeEach(async () => {
        harness = lunoraTest(schemaWithShardedTables(["skills", "skillStats", "userSkills", "skillHistory"]) as never);
        hash = await bodyHash(body());
    });

    afterEach(() => {
        harness.close();
    });

    const as = () => signedIn(harness, OWNER);
    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));

    it("creates back a child that was lost, and finishes the install", async () => {
        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
            markdown: pluginFile(hash),
        } as never);

        const install = await run(async (context) => {
            const { page } = await context.db.pluginInstalls.findMany({ where: { userId: OWNER } });

            return page[0];
        });
        const skill = await run(async (context) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page[0];
        });

        // The crash: the skill row is lost, and the install is left for repair.
        await run(async (context) => await context.db.delete("skills", skill._id));
        const link = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId: install._id } });

            return page[0];
        });

        await run(async (context) => await context.db.patch("pluginItems", link._id, { state: "intent" }));
        await run(async (context) => await context.db.patch("pluginInstalls", install._id, { status: "needs-repair" }));

        const result = await as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
            contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
            markdown: pluginFile(hash),
            pluginSlug: "daily-brief",
        } as never);

        // The result names what was made, as install does (a webhook's id and one-time secret travel the same way).
        expect(result).toMatchObject({ created: [expect.any(String)], items: [{ kind: "skill", title: "analyst" }], status: "installed" });

        const restored = await run(async (context) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page;
        });
        const after = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: install._id } }));

        expect(restored).toHaveLength(1);
        expect(restored[0]).toMatchObject({ name: "analyst", pluginInstallId: install._id });
        expect(after).toMatchObject({ status: "installed" });
    });

    it.each([
        ["the confirmation hash", async () => await confirmationHash(hash, "daily-brief", "1.0.0")],
        ["the file's body hash", async () => hash],
    ])("accepts %s as the token", async (_name, token) => {
        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
            markdown: pluginFile(hash),
        } as never);
        await run(async (context) => {
            const { page } = await context.db.pluginInstalls.findMany({ where: { userId: OWNER } });

            await context.db.patch("pluginInstalls", page[0]._id, { status: "needs-repair" });
        });

        await expect(
            as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
                contentHash: await token(),
                markdown: pluginFile(hash),
                pluginSlug: "daily-brief",
            } as never),
        ).resolves.toMatchObject({ status: "installed" });
    });

    it("finishes an install whose edited skill the rollback kept, and leaves the owner's edit alone", async () => {
        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
            markdown: pluginFile(hash),
        } as never);

        const { page: installs } = await run(async (context) => await context.db.pluginInstalls.findMany({ where: { userId: OWNER } }));
        const install = installs[0];
        const { page: skills } = await run(async (context) => await context.db.skills.findMany({ where: { userId: OWNER } }));
        const skill = skills[0];

        // What a kept rollback leaves: the skill edited by its owner, the link in place, the install awaiting repair.
        await run(async (context) => await context.db.patch("skills", skill._id, { instructions: "My own edit." }));
        await run(async (context) => await context.db.patch("pluginInstalls", install._id, { status: "needs-repair" }));

        const result = await as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
            contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
            markdown: pluginFile(hash),
            pluginSlug: "daily-brief",
        } as never);
        const after = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: install._id } }));
        const row = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skill._id } }));

        expect(result).toMatchObject({ status: "installed" });
        expect(after).toMatchObject({ status: "installed" });
        expect(row).toMatchObject({ instructions: "My own edit." });
    });

    it("refuses a repair while the plugin kill switch is on", async () => {
        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
            markdown: pluginFile(hash),
        } as never);

        const variables = workerEnv as Record<string, string | undefined>;

        variables.PLUGINS_KILL_SWITCH = "on";

        try {
            await expect(
                as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
                    contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
                    markdown: pluginFile(hash),
                    pluginSlug: "daily-brief",
                } as never),
            ).rejects.toThrow("switched off");
        } finally {
            delete variables.PLUGINS_KILL_SWITCH;
        }
    });

    it("repairs with the token a preview returns", async () => {
        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
            markdown: pluginFile(hash),
        } as never);

        await run(async (context) => {
            const install = await context.db.pluginInstalls.findFirst({ where: { userId: OWNER } });

            await context.db.patch("pluginInstalls", install._id, { status: "needs-repair" });
        });

        const previewed = await as().action(procedureAt("plugins_install_action", "previewPlugin"), { markdown: pluginFile(hash) } as never);

        await expect(
            as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
                contentHash: (previewed as { contentHash: string }).contentHash,
                markdown: pluginFile(hash),
                pluginSlug: "daily-brief",
            } as never),
        ).resolves.toMatchObject({ status: "installed" });
    });

    it("refuses a repair with a file that is not the one the install came from", async () => {
        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
            markdown: pluginFile(hash),
        } as never);

        await expect(
            as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
                contentHash: "d".repeat(64),
                markdown: pluginFile(hash),
                pluginSlug: "daily-brief",
            } as never),
        ).rejects.toThrow("not the file");
    });
    it("refuses a repair with a different file that names the same plugin, even with a valid hash of its own", async () => {
        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
            markdown: pluginFile(hash),
        } as never);

        const otherBody = buildBundleMarkdown({
            description: "",
            items: [{ key: "analyst", kind: "skill", skill: { ...ANALYST, instructions: "Something else entirely." } }],
            name: "Daily brief",
        });
        const otherHash = await bodyHash(otherBody);
        const otherFile = withPluginHeader(otherBody, { contentHash: otherHash, slug: "daily-brief", version: "1.0.0" });

        await expect(
            as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
                contentHash: await confirmationHash(otherHash, "daily-brief", "1.0.0"),
                markdown: otherFile,
                pluginSlug: "daily-brief",
            } as never),
        ).rejects.toThrow("not the file");

        const skills = await run(async (context) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page;
        });

        expect(skills.map((skill: { instructions: string }) => skill.instructions)).toEqual([ANALYST.instructions]);
    });

    it("refuses a repair whose file has the same body but another version in its header", async () => {
        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
            markdown: pluginFile(hash),
        } as never);

        // The body hash leaves the header out, so only the version check can tell this file from the installed one.
        const relabelled = withPluginHeader(body(), { contentHash: hash, slug: "daily-brief", version: "9.9.9" });

        await expect(
            as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
                contentHash: await confirmationHash(hash, "daily-brief", "1.0.0"),
                markdown: relabelled,
                pluginSlug: "daily-brief",
            } as never),
        ).rejects.toThrow("not the file");
    });

    it("does not finish the install while an entry the file holds cannot be planned now, and says why", async () => {
        const unplannable = buildBundleMarkdown({
            description: "",
            items: [{ key: "t", kind: "trigger", trigger: { model: "no-such-model", name: "On PR", type: "webhook" } }],
            name: "Daily brief",
        });
        const unplannableHash = await bodyHash(unplannable);
        const file = withPluginHeader(unplannable, { contentHash: unplannableHash, slug: "daily-brief", version: "1.0.0" });

        // An install that stopped before reaching its only entry: the row exists, no link does.
        const created = await run(
            async (context) =>
                await context.runMutation(procedureAt("plugins_install_steps", "createInstallRow"), {
                    contentHash: unplannableHash,
                    pluginSlug: "daily-brief",
                    userId: OWNER,
                    version: "1.0.0",
                }),
        );

        await run(
            async (context) =>
                await context.runMutation(procedureAt("plugins_install_steps", "markNeedsRepair"), {
                    generation: created.generation,
                    installId: created.installId,
                }),
        );

        await expect(
            as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
                contentHash: await confirmationHash(unplannableHash, "daily-brief", "1.0.0"),
                markdown: file,
                pluginSlug: "daily-brief",
            } as never),
        ).rejects.toThrow("not available");

        const after = await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: created.installId } }));
        const links = await run(async (context) => await context.db.pluginItems.findMany({ where: { installId: created.installId } }));

        expect(after).toMatchObject({ status: "needs-repair" });
        expect(links.page).toEqual([expect.objectContaining({ entryKey: expect.stringContaining("t"), state: "intent" })]);
    });

    it("reports a webhook it found made by an earlier call, so the owner can rotate the secret that may never have been shown", async () => {
        const file = buildBundleMarkdown({
            description: "",
            items: [{ key: "t", kind: "trigger", trigger: { model: MODEL, name: "On PR", type: "webhook" } }],
            name: "Daily brief",
        });
        const fileHash = await bodyHash(file);
        const markdown = withPluginHeader(file, { contentHash: fileHash, slug: "daily-brief", version: "1.0.0" });
        const token = await confirmationHash(fileHash, "daily-brief", "1.0.0");

        await as().action(procedureAt("plugins_install_action", "installPlugin"), { contentHash: token, markdown } as never);

        const { page: installs } = await run(async (context) => await context.db.pluginInstalls.findMany({ where: { userId: OWNER } }));
        const { page: triggers } = await run(async (context) => await context.db.triggers.findMany({ where: { userId: OWNER } }));
        const [install] = installs;
        const [trigger] = triggers;
        const { page: links } = await run(async (context) => await context.db.pluginItems.findMany({ where: { installId: install._id } }));
        const [link] = links;

        // The crash: the trigger committed, but the install stopped before its row was settled (and before the secret was returned).
        await run(async (context) => {
            await context.db.patch("pluginItems", link._id, { state: "intent" });
            await context.db.patch("pluginInstalls", install._id, { status: "needs-repair" });
        });

        const result = await as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
            contentHash: token,
            markdown,
            pluginSlug: "daily-brief",
        } as never);

        expect(result).toMatchObject({ adoptedWebhooks: [{ entryKey: link.entryKey, id: trigger._id }], created: [], status: "installed" });
    });

    it("does not mark an install partial for an unchanged trigger whose model was retired since an update carried it forward", async () => {
        const fileWith = (model: string) =>
            buildBundleMarkdown({
                description: "",
                items: [
                    { key: "analyst", kind: "skill", skill: ANALYST },
                    { key: "t", kind: "trigger", trigger: { model, name: "On PR", type: "webhook" } },
                ],
                name: "Daily brief",
            });
        const live = fileWith(MODEL);
        const liveHash = await bodyHash(live);

        await as().action(procedureAt("plugins_install_action", "installPlugin"), {
            contentHash: await confirmationHash(liveHash, "daily-brief", "1.0.0"),
            markdown: withPluginHeader(live, { contentHash: liveHash, slug: "daily-brief", version: "1.0.0" }),
        } as never);

        // The model is retired: the file now names one the planner cannot plan, and the installed trigger still holds the file's content.
        const retired = fileWith("no-such-model");
        const retiredHash = await bodyHash(retired);
        const install = await run(async (context) => {
            const { page } = await context.db.pluginInstalls.findMany({ where: { userId: OWNER } });

            return page[0];
        });
        const trigger = await run(async (context) => {
            const { page } = await context.db.triggers.findMany({ where: { userId: OWNER } });

            return page[0];
        });

        await run(async (context) => await context.db.patch("triggers", trigger._id, { model: "no-such-model" }));

        const links = await run(async (context) => {
            const { page } = await context.db.pluginItems.findMany({ where: { installId: install._id } });

            return page;
        });
        const triggerLink = links.find((row: { kind: string }) => row.kind === "trigger");
        const skillLink = links.find((row: { kind: string }) => row.kind === "skill");
        const skill = await run(async (context) => {
            const { page } = await context.db.skills.findMany({ where: { userId: OWNER } });

            return page[0];
        });
        const patched = await run(async (context) => await context.db.triggers.findFirst({ where: { _id: trigger._id } }));

        await run(async (context) => {
            await context.db.patch("pluginItems", triggerLink._id, { contentHash: await triggerRowHash(patched) });
            await context.db.delete("skills", skill._id);
            await context.db.patch("pluginItems", skillLink._id, { state: "intent" });
            await context.db.patch("pluginInstalls", install._id, { contentHash: retiredHash, status: "needs-repair" });
        });

        await as().action(procedureAt("plugins_repair_resume", "repairPlugin"), {
            contentHash: await confirmationHash(retiredHash, "daily-brief", "1.0.0"),
            markdown: withPluginHeader(retired, { contentHash: retiredHash, slug: "daily-brief", version: "1.0.0" }),
            pluginSlug: "daily-brief",
        } as never);

        expect(await run(async (context) => await context.db.pluginInstalls.findFirst({ where: { _id: install._id } }))).toMatchObject({
            partial: false,
            status: "installed",
        });
    });
});
