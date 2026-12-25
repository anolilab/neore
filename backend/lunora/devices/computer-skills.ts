/**
 * "Skills on my computers" in the skill settings: which skills AI tools keep in the home folder of the caller's OWN paired, online desktop
 * (`skills_list`: name, description, size and a fingerprint, no text), and the `SKILL.md` of the ones the person ticked (`skills_read`). A click
 * starts either (`lib/settings-call.ts`), and the computer asks in its own window every time.
 *
 * The desktop's Rust core holds the list of folders (`packages/device-core/src/computer_skills.rs`): a request picks from it by id and names a
 * skill by its folder's name, never a path. Nothing is stored here but the call: `skills/computer-copies.ts` saves what the person imports.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { authMutation, authQuery } from "../lib/crpc";
import { COMPUTER_SKILLS_LIST_TOOL, COMPUTER_SKILLS_READ_TOOL, isComputerSkillsTool } from "./lib/constants";
import { COMPUTER_SKILL_FOLDERS, MAX_COMPUTER_SKILLS_PER_READ, vComputerSkillFolder, vComputerSkillName } from "./lib/computer-skill-names";
import { startSettingsCall } from "./lib/settings-call";
import { isComputerSkillsCapable } from "./lib/state";
import { vDeviceCallStatus } from "./validators";

/** What the desktop's approval window names as the call's origin, where a chat call names its thread. */
const ORIGIN_TITLE = "Skills on my computers";

const vStatus = v.union(v.literal("found"), v.literal("left_out"), v.literal("missing"), v.literal("read"), v.literal("refused"), v.literal("too_large"));

const vEntry = v.object({
    description: v.optional(v.string()),
    folder: vComputerSkillFolder,
    name: v.string(),
    /** Files beside `SKILL.md`, which are not read. */
    otherFiles: v.optional(v.number()),
    path: v.string(),
    reason: v.optional(v.string()),
    sha256: v.optional(v.string()),
    size: v.optional(v.number()),
    status: vStatus,
    text: v.optional(v.string()),
    title: v.optional(v.string()),
});

type Entry = Infer<typeof vEntry>;

const STATUSES: ReadonlySet<string> = new Set<Entry["status"]>(["found", "left_out", "missing", "read", "refused", "too_large"]);
const FOLDERS: ReadonlySet<string> = new Set(COMPUTER_SKILL_FOLDERS);
const FINGERPRINT = /^[\da-f]{64}$/u;

const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
const text = (value: unknown, max: number): string | undefined => (typeof value === "string" ? value.slice(0, max) : undefined);

/** The device's signed output, kept to the fields and folders this side knows; anything else is dropped. `undefined`: not an answer. */
export const parseComputerSkills = (output: string | undefined): { skills: Entry[]; unlisted: number } | undefined => {
    let parsed: unknown;

    try {
        parsed = JSON.parse(output ?? "");
    } catch {
        return undefined;
    }

    const answer = (parsed ?? {}) as { skills?: unknown; unlisted?: unknown };

    if (!Array.isArray(answer.skills)) {
        return undefined;
    }

    const skills = answer.skills.flatMap((raw: unknown): Entry[] => {
        const entry = (raw ?? {}) as Record<string, unknown>;

        if (
            typeof entry.folder !== "string" ||
            !FOLDERS.has(entry.folder) ||
            typeof entry.name !== "string" ||
            entry.name.length === 0 ||
            typeof entry.status !== "string" ||
            !STATUSES.has(entry.status)
        ) {
            return [];
        }

        const known = {
            description: text(entry.description, 300),
            otherFiles: count(entry.otherFiles),
            reason: text(entry.reason, 200),
            sha256: typeof entry.sha256 === "string" && FINGERPRINT.test(entry.sha256) ? entry.sha256 : undefined,
            size: count(entry.size),
            text: text(entry.text, 100_000),
            title: text(entry.title, 300),
        };

        return [
            {
                ...Object.fromEntries(Object.entries(known).filter(([, value]) => value !== undefined)),
                folder: entry.folder as Entry["folder"],
                name: entry.name.slice(0, 64),
                path: text(entry.path, 300) ?? "",
                status: entry.status as Entry["status"],
            },
        ];
    });

    // Entries were sent but none is one this side knows: unreadable, not "no skills".
    return skills.length === 0 && answer.skills.length > 0 ? undefined : { skills, unlisted: count(answer.unlisted) ?? 0 };
};

export const startComputerSkillsCall = authMutation
    .input({
        deviceId: v.id("devices"),
        /** Absent: list. Present: read these. */
        skills: v.optional(
            v
                .array(v.object({ folder: vComputerSkillFolder, name: vComputerSkillName }))
                .check(
                    (picks) =>
                        picks.length > 0 &&
                        picks.length <= MAX_COMPUTER_SKILLS_PER_READ &&
                        new Set(picks.map(({ folder, name }) => `${folder}/${name}`)).size === picks.length,
                    { message: `Pick between one and ${String(MAX_COMPUTER_SKILLS_PER_READ)} different skills` },
                ),
        ),
    })
    .output(v.object({ callId: v.string() }))
    .mutation(async ({ args: { deviceId, skills }, ctx }) => {
        const toolName = skills === undefined ? COMPUTER_SKILLS_LIST_TOOL : COMPUTER_SKILLS_READ_TOOL;
        const started = await startSettingsCall(ctx, {
            deviceId,
            input: skills === undefined ? {} : { skills },
            isOutdated: (device) => !isComputerSkillsCapable(device),
            originTitle: ORIGIN_TITLE,
            toolName,
        });

        ctx.log.event("devices.start_computer_skills_call", { skills: skills?.length ?? 0, tool: toolName });

        return started;
    });

/**
 * Where one such call is and, once the computer answered, its skills. The caller's own calls of these two tools only, and never to an
 * impersonating admin: the files are the person's own.
 */
export const getComputerSkillsCall = authQuery
    .input({ callId: v.id("deviceCalls") })
    .output(
        v.union(
            v.null(),
            v.object({
                code: v.optional(v.literal("ANSWER_UNREADABLE")),
                error: v.optional(v.string()),
                phase: v.optional(v.union(v.literal("prompting"), v.literal("running"))),
                skills: v.optional(v.array(vEntry)),
                status: vDeviceCallStatus,
                /** Skills the computer has and did not list, past its cap. */
                unlisted: v.optional(v.number()),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        if (ctx.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A device cannot be used while impersonating");
        }

        const call = await ctx.db.deviceCalls.findFirst({ where: { _id: args.callId as Id<"deviceCalls">, userId: ctx.user.userId } });

        if (!call || !isComputerSkillsTool(call.toolName)) {
            return null;
        }

        const answer = call.status === "completed" ? parseComputerSkills(call.output) : undefined;

        // A result the computer sent but this side cannot read is a failed look, never one that found no skills.
        if (answer === undefined && call.status === "completed") {
            return { code: "ANSWER_UNREADABLE" as const, error: "The computer's answer could not be read", status: "failed" as const };
        }

        return {
            status: call.status,
            ...(call.error !== undefined && { error: call.error }),
            ...(call.phase !== undefined && { phase: call.phase }),
            ...answer,
        };
    });
