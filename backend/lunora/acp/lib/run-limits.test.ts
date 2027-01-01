/** What a run nobody is there for is held to on both sides, by the backend and by the computer: one change must not reach only one of them. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { RunSource } from "../validators";
import { ANSWER_MINUTES, HOST_TURN_MAX_MS } from "./constants";
import { ORIGIN_REFUSALS, ORIGINS } from "./origin";
import { NO_ROOM_PHRASES } from "./run-end";
import {
    AGENTS_PLACE,
    bringsOthersText,
    FEW_PLACES,
    FOLDERS_PLACE,
    MAX_OTHERS_RUNS_A_DAY,
    MAX_OTHERS_TURNS,
    MAX_RUNS_A_DAY,
    OTHERS_SWITCH_NAME,
    PLACES_KEPT_FROM_OTHERS,
    RUN_WAIT_MINUTES,
    SWITCH_NAME,
} from "./run-facts";
import { RUN_REFUSALS } from "./run-place";

/** A new one does not compile until it is here. */
const SOURCES: Readonly<Record<RunSource, true>> = { dependency: true, manual: true, schedule: true, webhook: true };

const DESKTOP_TURNS = /^ {4}unattended: \{\n(?: {8}.*\n)*? {8}maxTurns: (\d+),$/mu;
const CORE_SOURCES = /pub enum RunSource \{(.*?)\n\}/su;
const DESKTOP_SOURCES = /SOURCE_WORDS[^{]*\{(.*?)\n\};/su;

const CORE_WORKTREES = /const MAX_PER_FOLDER: usize = (\d+);/u;

const WINDOW_PAGE = /<section id="page-agents"(.*?)<\/section>/u;
const LOCALES = ["de", "es", "fr", "it", "ja", "pl", "pt", "zh"];
const OTHERS_SOURCES = /OTHERS_SOURCES: ReadonlySet<RunSource> = new Set\(\[(.*?)\]\);/u;
const OTHERS_ARM = /=> false,\s*(RunSource::.*?) => true,/su;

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

    it("hold what others can have written apart on all three sides", () => {
        expect(core("unattended/runs.rs")).toContain(`pub const MAX_OTHERS_A_DAY: usize = ${String(MAX_OTHERS_RUNS_A_DAY)};`);
        expect(core("acp_worktree.rs")).toContain(`const PLACES_KEPT_FROM_OTHERS: usize = ${String(PLACES_KEPT_FROM_OTHERS)};`);
        expect(desktop("origin-prompts.ts")).toContain(`export const MAX_OTHERS_TURNS = ${String(MAX_OTHERS_TURNS)};`);
        expect(read("apps/desktop/src/device/window/unattended-switch.ts")).toContain(`export const OTHERS_SWITCH = "${OTHERS_SWITCH_NAME}";`);

        const ofTheApp = OTHERS_SOURCES.exec(desktop("origin-prompts.ts"))?.[1] ?? "";
        const ofTheCore = OTHERS_ARM.exec(core("envelope.rs"))?.[1] ?? "";

        // The core and the app know sources the backend has none of yet.
        for (const source of Object.keys(SOURCES)) {
            expect(ofTheApp.includes(`"${source}"`)).toBe(bringsOthersText(source));
            expect(ofTheCore.includes(`RunSource::${source.charAt(0).toUpperCase()}${source.slice(1)}`)).toBe(bringsOthersText(source));
        }
    });

    it("are the numbers the person reads", () => {
        expect(RUN_REFUSALS.busy.text).toContain(`${String(ORIGINS.unattended.maxTurns)} runs were at work`);
        expect(RUN_REFUSALS.day_full.text).toContain(`${String(MAX_RUNS_A_DAY)} runs have started`);
        expect(RUN_REFUSALS.late.text).toContain(`within ${String(RUN_WAIT_MINUTES)} minutes`);
        expect(RUN_REFUSALS.offline.text).toContain(`for ${String(RUN_WAIT_MINUTES)} minutes`);
    });

    it("are the numbers of the user docs", () => {
        const [, section = ""] = read("docs/devices.mdx").replaceAll(/\s+/gu, " ").split("## Starts from your tasks", 2);
        const placesOfAFolder = Number(CORE_WORKTREES.exec(core("acp_worktree.rs"))?.[1]);

        expect(section).toContain(`If nobody answers for ${String(ANSWER_MINUTES)} minutes`);
        expect(section).toContain(`is waited for up to ${String(RUN_WAIT_MINUTES)} minutes`);
        expect(section).toContain(`when ${String(MAX_RUNS_A_DAY)} runs have started on that computer within 24 hours`);
        // Written as words there.
        expect([ORIGINS.unattended.maxTurns, placesOfAFolder]).toEqual([3, 10]);
        expect(section).toContain("has three runs at work");
        expect(section).toContain("has room for ten worktrees");
        expect(FEW_PLACES).toBeLessThan(placesOfAFolder);
    });

    it("say where the window has the switch and the worktrees, by the names it has for them", () => {
        const window = read("apps/desktop/src/device/window/device.html").replaceAll(/\s+/gu, " ");
        const page = WINDOW_PAGE.exec(window)?.[1] ?? "";

        for (const [place, list] of [
            [AGENTS_PLACE, "acp-agents"],
            [FOLDERS_PLACE, "acp-folders"],
        ] as const) {
            const [title = "", heading = ""] = place.split(" → ", 2);
            const block = page.split('block"').find((part) => part.includes(`id="${list}"`)) ?? "";

            expect(page).toContain(`id="page-agents-heading" class="page-title" tabindex="-1">${title}</h2>`);
            expect(block).toMatch(new RegExp(`^[^<]*> <h3[^>]*>${heading}</h3>`, "u"));
            expect(read("docs/devices.mdx").replaceAll(/\s+/gu, " ")).toContain(`**${place}**`);
            expect(read("apps/web/src/features/devices/components/computer-place-fields.tsx")).toContain(place);

            // The window has one language: a translation names the place as its own text does.
            for (const locale of LOCALES) {
                const naming = read(`apps/web/src/locales/${locale}/messages.po`)
                    .split("\n\n")
                    .filter((entry) => entry.split("msgstr", 1)[0]?.includes(place));

                expect(naming).not.toHaveLength(0);
                expect(naming.map((entry) => entry.split("msgstr", 2)[1])).toEqual(naming.map(() => expect.stringContaining(place)));
            }
        }

        expect(RUN_REFUSALS.switch_off.text).toContain(`under ${AGENTS_PLACE}.`);
        expect(RUN_REFUSALS.not_approved.text).toContain(`under ${AGENTS_PLACE}.`);
        expect(RUN_REFUSALS.worktrees_off.text).toContain(`under ${FOLDERS_PLACE}.`);
    });

    it("are told in the stories by the words the person gets", () => {
        const fixtures = ["computer-tasks.ts", "agent-settings.ts"].map((file) => read(`apps/web/src/storybook/fixtures/${file}`)).join("\n");

        expect(fixtures).toContain(`"${ORIGIN_REFUSALS.unattended_unanswered.text("unattended")}"`);
        expect(fixtures).toContain(`"${RUN_REFUSALS.offline.text}"`);
        expect(read("backend/lunora/acp/lib/run-end.ts")).toContain("The agent is signed out on the computer. Sign it in there, then run it again.");
        expect(fixtures).toContain('"The agent is signed out on the computer. Sign it in there, then run it again."');
    });

    it("call the switch what the window calls it, there, on the web and in the docs", () => {
        const texts = [
            "apps/desktop/src/device/window/acp-page.ts",
            "apps/desktop/src/device/window/device.html",
            "apps/desktop/src/acp/origin-prompts.ts",
            "apps/web/src/features/devices/components/computer-place-fields.tsx",
            "apps/web/src/features/tasks/hooks/use-skip-reasons.ts",
            "docs/devices.mdx",
        ];

        for (const path of texts) {
            expect(read(path)).toContain(SWITCH_NAME);
        }

        for (const path of [
            "apps/desktop/src/device/window/device.html",
            "apps/desktop/src/device/window/unattended-switch.ts",
            "apps/web/src/features/devices/components/computer-place-fields.tsx",
            "docs/devices.mdx",
            "docs/triggers.mdx",
        ]) {
            expect(read(path).replaceAll(/\s+/gu, " ")).toContain(OTHERS_SWITCH_NAME);
        }

        // The window has one language, so no translation may change the names.
        for (const locale of LOCALES) {
            const entries = read(`apps/web/src/locales/${locale}/messages.po`).split("\n\n");

            for (const name of [SWITCH_NAME, OTHERS_SWITCH_NAME]) {
                const named = entries.filter((entry) => entry.includes(`“${name}”`)).map((entry) => entry.split("msgstr", 2)[1]);

                expect(named).not.toHaveLength(0);
                expect(named).toEqual(named.map(() => expect.stringContaining(name)));
            }
        }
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
