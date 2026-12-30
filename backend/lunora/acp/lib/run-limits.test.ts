/** What a run nobody is there for is held to on both sides, by the backend and by the computer: one change must not reach only one of them. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { RunSource } from "../validators";
import { ANSWER_MINUTES, HOST_TURN_MAX_MS } from "./constants";
import { ORIGINS } from "./origin";
import { NO_ROOM_PHRASES } from "./run-end";
import { MAX_RUNS_A_DAY, RUN_REFUSALS, RUN_WAIT_MS } from "./run-place";

/** A new one does not compile until it is here. */
const SOURCES: Readonly<Record<RunSource, true>> = { dependency: true, manual: true, schedule: true };

const DESKTOP_TURNS = /^ {4}unattended: \{\n(?: {8}.*\n)*? {8}maxTurns: (\d+),$/mu;
const CORE_SOURCES = /pub enum RunSource \{(.*?)\n\}/su;
const DESKTOP_SOURCES = /SOURCE_WORDS[^{]*\{(.*?)\n\};/su;

const ROOT = join(import.meta.dirname, "../../../..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const core = (file: string): string => read(`packages/device-core/src/${file}`);
const desktop = (file: string): string => read(`apps/desktop/src/acp/${file}`);

describe("the limits of a run nobody is there for", () => {
    it("are the same numbers here, in the core and in the desktop app", () => {
        expect(core("unattended/runs.rs")).toContain(`pub const MAX_A_DAY: usize = ${String(MAX_RUNS_A_DAY)};`);
        expect(core("acp_worktree.rs")).toContain(`const RUN_MAX_MS: u64 = ${String(HOST_TURN_MAX_MS / 3_600_000)} * 60 * 60 * 1000;`);
        expect(desktop("origin-prompts.ts")).toContain(`export const ANSWER_MINUTES = ${String(ANSWER_MINUTES)};`);
        expect(DESKTOP_TURNS.exec(desktop("origin-prompts.ts"))?.[1]).toBe(String(ORIGINS.unattended.maxTurns));
    });

    it("are the numbers the person reads", () => {
        expect(RUN_REFUSALS.busy.text).toContain(`${String(ORIGINS.unattended.maxTurns)} runs were at work`);
        expect(RUN_REFUSALS.day_full.text).toContain(`${String(MAX_RUNS_A_DAY)} runs have started`);
        expect(RUN_REFUSALS.late.text).toContain(`within ${String(RUN_WAIT_MS / 60_000)} minutes`);
        expect(RUN_REFUSALS.offline.text).toContain(`for ${String(RUN_WAIT_MS / 60_000)} minutes`);
    });

    it("know a folder without room by the words of the core and of the app", () => {
        const [ofTheApp, ofTheCore] = NO_ROOM_PHRASES;

        expect(NO_ROOM_PHRASES).toHaveLength(2);
        expect(desktop("worktree.ts")).toContain(`too_many: "${String(ofTheApp)}"`);
        expect(core("acp_worktree.rs")).toContain(`const START_TOO_MANY: &str = "${String(ofTheCore)}";`);
    });

    it("name only sources that the core knows, and the app has a word for", () => {
        const known = CORE_SOURCES.exec(core("envelope.rs"))?.[1] ?? "";
        const words = DESKTOP_SOURCES.exec(desktop("origin-prompts.ts"))?.[1] ?? "";

        for (const source of Object.keys(SOURCES)) {
            expect(known).toContain(`\n    ${source.charAt(0).toUpperCase()}${source.slice(1)},\n`);
            expect(words).toContain(`\n    ${source}: "`);
        }
    });
});
