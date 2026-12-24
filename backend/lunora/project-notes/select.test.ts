/**
 * Which notes a run is given, over a project of 40 decisions and 80 notes: standing decisions first whatever is asked, then the
 * decisions that match, then the notes, within the run's room; beside personal memory at most its 3 reserved places.
 */
import { describe, expect, it } from "vitest";

import type { TeamNoteEntry } from "./frame";
import { selectTeamNotes, TEAM_NOTES_ROOM, TEAM_RESERVED } from "./select";

const TOPICS = ["postgres", "webhooks", "passkeys", "typography", "invoices", "telemetry", "migrations", "localisation", "sandboxing", "embeddings"];

const entry = (title: string, kind: "decision" | "note", fields: Partial<TeamNoteEntry> = {}): TeamNoteEntry => {
    return { body: `${title}.`, by: "teammate", day: "2026-10-12", kind, title, ...fields };
};

/** Newest first, as the rows are read: 40 decisions (2 standing, one per topic, filler) and 80 notes (one per topic, filler). */
const PROJECT: TeamNoteEntry[] = [
    entry("Standing rule, never force push", "decision", { standing: true }),
    ...TOPICS.map((topic) => entry(`Decided on ${topic}`, "decision")),
    ...Array.from({ length: 28 }, (_, index) => entry(`Gardening choice ${String(index)}`, "decision")),
    entry("Standing rule, ship behind flags", "decision", { standing: true }),
    ...TOPICS.map((topic) => entry(`Remember about ${topic}`, "note")),
    ...Array.from({ length: 70 }, (_, index) => entry(`Gardening remark ${String(index)}`, "note")),
];

const titlesOf = (searchText: string, room: { characters: number; entries: number }): string[] =>
    selectTeamNotes(PROJECT, searchText, room).map((line) => line.slice(line.indexOf(": ") + 2, line.indexOf(" — ")));

describe("what a run is given", () => {
    it("holds 40 decisions and 80 notes in the fixture", () => {
        expect(PROJECT.filter((row) => row.kind === "decision")).toHaveLength(40);
        expect(PROJECT.filter((row) => row.kind === "note")).toHaveLength(80);
    });

    it.each(TOPICS)("gives the standing decisions, then the decision on %s, then its note", (topic) => {
        expect(titlesOf(`how do we handle ${topic} here`, TEAM_NOTES_ROOM.alone)).toEqual([
            "Standing rule, never force push",
            "Standing rule, ship behind flags",
            `Decided on ${topic}`,
            `Remember about ${topic}`,
        ]);
    });

    it("takes at most the 3 reserved places beside personal memory, decisions before notes", () => {
        expect(titlesOf("how do we handle postgres here", TEAM_NOTES_ROOM.besideMemory)).toEqual([
            "Standing rule, never force push",
            "Standing rule, ship behind flags",
            "Decided on postgres",
        ]);
        expect(TEAM_NOTES_ROOM.besideMemory.entries).toBe(TEAM_RESERVED);
    });

    it("takes 6 places alone", () => {
        expect(titlesOf("compare postgres webhooks passkeys typography invoices telemetry", TEAM_NOTES_ROOM.alone)).toHaveLength(6);
    });

    it("gives only the standing decisions to a prompt of two words or fewer", () => {
        for (const prompt of ["", "thanks", "postgres please"]) {
            expect(titlesOf(prompt, TEAM_NOTES_ROOM.alone)).toEqual(["Standing rule, never force push", "Standing rule, ship behind flags"]);
        }
    });

    it("skips an entry that does not fit, never cuts it, and takes the next that does", () => {
        const long = entry("Postgres at length", "decision", { body: `postgres ${"detail ".repeat(140)}` });
        const short = entry("Postgres in short", "note", { body: "postgres" });
        const lines = selectTeamNotes([long, short], "what about postgres then", { characters: 500, entries: 3 });

        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("Postgres in short");
    });

    it("keeps the whole block within the run's characters", () => {
        const wide = Array.from({ length: 10 }, (_, index) => entry(`Standing ${String(index)}`, "decision", { body: "x".repeat(400), standing: true }));

        for (const room of [TEAM_NOTES_ROOM.alone, TEAM_NOTES_ROOM.besideMemory]) {
            expect(selectTeamNotes(wide, "", room).join("").length).toBeLessThanOrEqual(room.characters);
        }
    });
});
