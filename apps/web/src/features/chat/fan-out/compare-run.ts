import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { classifyPatch, splitPatchFiles } from "@neore/client-runtime";

export type RunChanges = ReturnOf<typeof api.acp.run_changes.getRunChanges>;

/** One reply that wrote the file: `messageId` names its patch, which it may not have kept. */
export interface FileTurn {
    added: number;
    hasPatch: boolean;
    messageId: string;
    removed: number;
}

/** What one agent recorded of one file, over all its turns. */
export interface FileOfAgent {
    added: number;
    removed: number;
    turns: FileTurn[];
}

export interface ComparedFile {
    /** One for each chat, in the order of the run; `undefined` where none recorded the file. */
    agents: (FileOfAgent | undefined)[];
    path: string;
}

/** Every file any of them recorded: those more of them wrote first, since there is something to compare, then by name. */
export const compareRun = (chats: RunChanges): ComparedFile[] => {
    const files = new Map<string, ComparedFile>();

    for (const [index, { turns }] of chats.entries()) {
        for (const { files: written, hasPatch, messageId } of turns) {
            for (const { added, path, removed } of written) {
                const file = files.get(path) ?? { agents: chats.map(() => undefined), path };
                const before = file.agents[index] ?? { added: 0, removed: 0, turns: [] };

                files.set(path, file);
                file.agents[index] = {
                    added: before.added + added,
                    removed: before.removed + removed,
                    turns: [...before.turns, { added, hasPatch, messageId, removed }],
                };
            }
        }
    }

    const writersOf = ({ agents }: ComparedFile): number => agents.filter((agent) => agent !== undefined).length;

    return [...files.values()].toSorted((a, b) => writersOf(b) - writersOf(a) || a.path.localeCompare(b.path));
};

/** The part of a turn's patch that is about one file; `undefined` when the patch leaves it out. */
export const patchOfFile = (patch: string, path: string): string | undefined => {
    const lines = splitPatchFiles(classifyPatch(patch))
        .filter((file) => file.path === path)
        .flatMap((file) => file.lines);

    return lines.length === 0 ? undefined : `${lines.map(({ text }) => text).join("\n")}\n`;
};
