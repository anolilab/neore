/**
 * Skills of the account that came from a skill on one of the person's own computers (`devices/computer-skills.ts`), and keeping the two in step:
 * a skill is created from the computer's `SKILL.md`, or an earlier copy takes its newer text. The way back needs no copy: a coding agent on
 * a paired computer is told the account's skills with a message (`docs/agents/acp-context.md`), and nothing here writes on a computer.
 *
 * The text comes from the page, which read it from the computer after its owner allowed that in the computer's window; it is parsed here
 * by the rules of every import (`io.ts#importSkill`) and is an upload in every respect: marked imported, private, its tools checked. What
 * is remembered is where it came from, the fingerprint of the text and the skill's revision it became, on the owner's own link row.
 */
import { LunoraError, v } from "lunorash/server";

import { api } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { vComputerSkillFolder, vComputerSkillName } from "../devices/lib/computer-skill-names";
import { sha256Hex } from "../lib/crypto";
import { authAction, authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { planSkillImport } from "./import-plan";
import { getToolRegistry } from "./jit-tool-loader";
import { parseSkillMarkdown } from "./markdown";

const vPlace = v.object({ deviceId: v.id("devices"), folder: vComputerSkillFolder, name: vComputerSkillName });

/** The caller's own skills that came from a computer: where from, and whether their text was changed here since. */
export const listComputerCopies = authQuery
    .input({})
    .output(
        v.array(
            v.object({
                /** The skill was edited in the app since its text was taken: an update replaces that. */
                changedHere: v.boolean(),
                deviceId: v.string(),
                folder: v.string(),
                name: v.string(),
                sha256: v.string(),
                skillId: v.string(),
                slug: v.string(),
                syncedAt: v.number(),
            }),
        ),
    )
    .query(async ({ ctx }) => {
        const { userId } = ctx.user;
        const { page: links } = await ctx.db.userSkills.findMany({ where: { computerCopy: { isNull: false }, userId } });

        if (links.length === 0) {
            return [];
        }

        // Without the instructions, which may be long: only what the list says of each.
        const { page } = await ctx.db.skills.findMany({
            select: ["currentVersion", "slug"],
            where: { _id: { in: links.map((link) => link.skillId) }, userId },
        });
        // The selection's own type keeps one of several columns at a time.
        const skills = page as unknown as Pick<Doc<"skills">, "_id" | "currentVersion" | "slug">[];
        const byId = new Map(skills.map((skill) => [skill._id as string, skill]));

        return links.flatMap(({ computerCopy, skillId }) => {
            const skill = byId.get(skillId as string);

            if (!computerCopy || !skill) {
                return [];
            }

            const { version, ...copy } = computerCopy;

            return [{ ...copy, changedHere: (skill.currentVersion ?? 1) !== version, skillId: skillId as string, slug: skill.slug }];
        });
    });

/** Remembers on the owner's link row what a skill's text came from. The device is checked here: a copy names only the caller's own computer. */
export const recordComputerCopy = internalMutation
    .input({ place: vPlace, sha256: v.string().max(64), skillId: v.id("skills"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { place, sha256, skillId, userId }, ctx }) => {
        const [skill, link] = await Promise.all([
            ctx.db.skills.findFirst({ consistency: "primary", where: { _id: skillId, userId } }),
            ctx.db.userSkills.findFirst({ where: { skillId, userId } }),
        ]);

        // Deleted in between: there is nothing to remember it on.
        if (skill && link) {
            await ctx.db.patch("userSkills", link._id, { computerCopy: { ...place, sha256, syncedAt: ctx.now, version: skill.currentVersion ?? 1 } });
        }

        return null;
    });

/** Whether `deviceId` is the caller's own computer, and `skillId`, when named, a skill of theirs that came from a computer. */
export const checkComputerSave = internalMutation
    .input({ deviceId: v.id("devices"), skillId: v.optional(v.id("skills")), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { deviceId, skillId, userId }, ctx }) => {
        if (!(await ctx.db.devices.findFirst({ where: { _id: deviceId, userId } }))) {
            throw new LunoraError("NOT_FOUND", "Device not found");
        }

        if (skillId !== undefined) {
            const link = await ctx.db.userSkills.findFirst({ where: { skillId, userId } });
            const skill = await ctx.db.skills.findFirst({ where: { _id: skillId, userId } });

            if (!link?.computerCopy || !skill) {
                throw new LunoraError("NOT_FOUND", "Skill not found");
            }
        }

        return null;
    });

/**
 * Saves one `SKILL.md` read from the caller's own computer: as a new skill, or with `skillId` as the newer text of the one that came from
 * there. An update keeps the slug (chats and people use it) and the revision it replaces, and changes nothing the file does not say.
 */
export const saveComputerSkill = authAction
    .use(rateLimit("skills/create"))
    .input({
        markdown: v.string().max(MAX_LENGTH.document),
        place: vPlace,
        skillId: v.optional(v.id("skills")),
    })
    .output(v.object({ skillId: v.id("skills"), slug: v.optional(v.string()), warnings: v.array(v.string()) }))
    .action(async ({ args: { markdown, place, skillId }, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;

        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Skills cannot be taken from a computer while impersonating");
        }

        await ctx.runMutation(internal.skills.computer_copies.checkComputerSave, { deviceId: place.deviceId, ...(skillId && { skillId }), userId });

        const saved = skillId === undefined ? await ctx.runAction(api.skills.io.importSkill, { markdown }) : await update(ctx, skillId, markdown);

        await ctx.runMutation(internal.skills.computer_copies.recordComputerCopy, {
            place,
            sha256: await sha256Hex(markdown),
            skillId: saved.skillId,
            userId,
        });

        ctx.log.event("skills.save_computer_skill", { updated: skillId !== undefined, warningCount: saved.warnings.length });

        return saved;
    });

const update = async (ctx: Pick<ActionCtx, "runMutation">, skillId: Id<"skills">, markdown: string): Promise<{ skillId: Id<"skills">; warnings: string[] }> => {
    const parsed = parseSkillMarkdown(markdown);

    if (!parsed.ok) {
        throw new LunoraError("BAD_REQUEST", parsed.errors.join("; "));
    }

    const knownTools = new Set(getToolRegistry().map((tool) => tool.name));
    const { category, config, description, icon, instructions, name, tags, variables, version, warnings } = planSkillImport(parsed.skill, (tool) =>
        knownTools.has(tool),
    );

    await ctx.runMutation(api.skills.functions.updateSkill, {
        ...(category !== undefined && { category }),
        changeType: "import",
        ...(config !== undefined && { config }),
        description,
        ...(icon !== undefined && { icon }),
        instructions,
        name,
        skillId,
        ...(tags !== undefined && { tags }),
        ...(variables !== undefined && { variables }),
        ...(version !== undefined && { version }),
    });

    return { skillId, warnings: [...parsed.warnings, ...warnings] };
};
