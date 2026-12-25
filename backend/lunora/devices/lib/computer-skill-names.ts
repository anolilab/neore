/** How a skill on a paired computer is named: a folder the computer knows and the name of the skill's own folder in it, never a path. */
import { v } from "lunorash/server";

/** The folders the computer looks into, by id. Keep in step with `FOLDERS` in `packages/device-core/src/computer_skills.rs`. */
export const COMPUTER_SKILL_FOLDERS = ["agents", "claude", "codex", "cursor", "gemini"] as const;

/** The most skills one read takes (`MAX_PICKED` there). */
export const MAX_COMPUTER_SKILLS_PER_READ = 10;

export const vComputerSkillFolder = v.union(v.literal("agents"), v.literal("claude"), v.literal("codex"), v.literal("cursor"), v.literal("gemini"));

const NAME = /^[\p{L}\p{N}_ -][\p{L}\p{N}._ -]{0,63}$/u;

export const vComputerSkillName = v.string().check((name) => NAME.test(name), { message: "Invalid skill name" });
