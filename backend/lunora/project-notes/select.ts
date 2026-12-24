/**
 * Which of a project's notes a run is given: pure, over the rows read for it, with no vector index and no model call.
 *
 * Standing decisions come first and are given whatever the prompt asks. Then the decisions that share a salient term with the
 * prompt, best first, then such notes. A prompt of two words or fewer matches nothing. An entry that does not fit the run's room
 * is skipped, never cut, so what a model reads is a whole note.
 */
import { countSearchWords, MIN_SEARCH_WORDS } from "../chat/lib/search-words";
import { keywordSignalsFor, type RankCandidate } from "../memory/retrieve-ranking";
import { type TeamNoteEntry, teamNoteLine } from "./frame";

/** Of the 8 places for what a run remembers, the most the team notes take from a run that also reads personal memory. */
export const TEAM_RESERVED = 3;

/** Room for a run that reads personal memory too, and for one that reads none (a shared or group chat, a task, memory off). */
export const TEAM_NOTES_ROOM = {
    alone: { characters: 3000, entries: 6 },
    besideMemory: { characters: 1500, entries: TEAM_RESERVED },
} as const;

/** The entries that match the prompt, best score first; equal scores keep the order they came in (newest first). */
const matching = (entries: ReadonlyArray<TeamNoteEntry>, searchText: string): TeamNoteEntry[] => {
    if (countSearchWords(searchText) < MIN_SEARCH_WORDS) {
        return [];
    }

    const candidates: RankCandidate[] = entries.map((entry, index) => {
        return { _id: String(index), lastConfirmedAt: 0, memory: `${entry.title} ${entry.body} ${entry.why ?? ""}`, type: "context" };
    });
    const { keywordScores } = keywordSignalsFor(candidates, searchText);
    const scoreOf = (index: number): number => keywordScores.get(String(index)) ?? 0;

    return entries
        .map((entry, index) => {
            return { entry, score: scoreOf(index) };
        })
        .filter(({ score }) => score > 0)
        .toSorted((first, second) => second.score - first.score)
        .map(({ entry }) => entry);
};

/** The lines of the entries a run is given, in order, within `room`. */
export const selectTeamNotes = (entries: ReadonlyArray<TeamNoteEntry>, searchText: string, room: { characters: number; entries: number }): string[] => {
    const standing = entries.filter((entry) => entry.standing === true);
    const rest = entries.filter((entry) => entry.standing !== true);
    const ordered = [
        ...standing,
        ...matching(
            rest.filter((entry) => entry.kind === "decision"),
            searchText,
        ),
        ...matching(
            rest.filter((entry) => entry.kind === "note"),
            searchText,
        ),
    ];
    const lines: string[] = [];
    let characters = 0;

    for (const entry of ordered) {
        if (lines.length >= room.entries) {
            break;
        }

        const line = teamNoteLine(entry);

        if (characters + line.length <= room.characters) {
            lines.push(line);
            characters += line.length;
        }
    }

    return lines;
};
