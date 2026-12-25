import type { ReactNode } from "react";
import { createContext, use } from "react";

/** A file a coding agent names in its reply, and the lines it means. */
export interface FileReference {
    endLine?: number;
    line?: number;
    /** As the agent wrote it, with forward slashes: relative to its folder, or a whole path on that computer. */
    path: string;
}

/** Draws a file name as something to open, or `null` to leave it as the reply wrote it. */
export type RenderFileReference = (reference: FileReference, children: ReactNode) => ReactNode;

/** Given by an app that can open the files an agent on a computer names. Without it a reply's file names are plain text. */
export const FileReferenceContext = createContext<RenderFileReference | null>(null);

export const useFileReference = (): RenderFileReference | null => use(FileReferenceContext);

const MAX_LENGTH = 400;
/** The lines behind a path: `:42`, `:42:7` (a column, which is left out) and `:42-50`; and as in a web address, `#L42` and `#L42-L50`. */
const COLON_LINES = /:(\d{1,7})(?:-(\d{1,7})|:\d{1,7})?$/u;
const HASH_LINES = /#L(\d{1,7})(?:-L?(\d{1,7}))?$/u;
const DOT_SLASH = /^(?:\.\/)+/u;
const EXTENSION = /\.([a-z][a-z\d]{0,9})$/iu;
/** What a path in a repository is written with. Anything else (a glob, a call, a flag) is code, not a file name. */
const PATH = /^[\p{L}\p{N}_.@/+()[\] $~-]+$/u;
const SCHEME = /^[a-z][a-z\d+.-]*:/iu;
const WINDOWS_DRIVE = /^[a-z]:\//iu;

/** Endings a lone name (`config.ts`, no folder) is taken for a file by: `console.log` and `example.com` have one too. */
const FILE_ENDINGS: ReadonlySet<string> = new Set(
    (
        "astro bash c cc cfg cjs conf cpp cs css csv cts cxx dart env ex exs fish gif go gradle graphql h hpp html hs ico ini ipynb java jpeg jpg js json json5 jsonc jsx kt kts less lock lua " +
        "m md mdx mjs mk ml mm mts pdf php pl plist png po prisma properties proto ps1 py r rb rs sass scala scss sh sql svelte svg swift tf toml ts tsx txt vue wasm webp xml yaml yml zig zsh"
    ).split(" "),
);
/** Files that have no ending. */
const BARE_NAMES: ReadonlySet<string> = new Set(["Cargo.lock", "Dockerfile", "Gemfile", "LICENSE", "Makefile", "Procfile", "Rakefile"]);

const linesOf = (match: RegExpExecArray | null): Pick<FileReference, "endLine" | "line"> => {
    const line = Number(match?.[1] ?? 0);
    const endLine = Number(match?.[2] ?? 0);

    return { ...(line > 0 && { line }), ...(line > 0 && endLine > line && { endLine }) };
};

const splitLines = (text: string): FileReference => {
    const match = COLON_LINES.exec(text) ?? HASH_LINES.exec(text);

    return { ...linesOf(match), path: (match === null ? text : text.slice(0, match.index)).replaceAll("\\", "/") };
};

const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The file a piece of inline code names, or `undefined` when it is some other code. */
export const fileOfCode = (code: string): FileReference | undefined => {
    if (code.length > MAX_LENGTH || code.trim() !== code) {
        return undefined;
    }

    const reference = splitLines(code);
    const { path } = reference;
    const name = nameOf(path);
    const ending = EXTENSION.exec(name)?.[1]?.toLowerCase();
    const isWindows = WINDOWS_DRIVE.test(path);

    if (!PATH.test(isWindows ? path.slice(2) : path) || path.includes("//") || (SCHEME.test(path) && !isWindows)) {
        return undefined;
    }

    if (BARE_NAMES.has(name) || (name.startsWith(".") && name.length > 1 && !name.includes(" ") && path.includes("/"))) {
        return reference;
    }

    // With a space it is a sentence or a command, unless a folder and an ending say otherwise.
    if (ending === undefined || (path.includes(" ") && !path.includes("/"))) {
        return undefined;
    }

    return FILE_ENDINGS.has(ending) || (path.includes("/") && reference.line !== undefined) ? reference : undefined;
};

/** The file a link in a reply points at, or `undefined` for a link to anywhere else. The agent wrote it as a link, so any name will do. */
export const fileOfHref = (href: string): FileReference | undefined => {
    let text = href.startsWith("file://") ? href.slice("file://".length) : href;

    try {
        text = decodeURI(text);
    } catch {
        // Not an encoded address: read as it is.
    }

    if (text.length > MAX_LENGTH || text.startsWith("//") || text.startsWith("#") || text.includes("?")) {
        return undefined;
    }

    const reference = splitLines(text);

    if (reference.path === "" || reference.path.endsWith("/") || (SCHEME.test(reference.path) && !WINDOWS_DRIVE.test(reference.path))) {
        return undefined;
    }

    return EXTENSION.test(nameOf(reference.path)) || BARE_NAMES.has(nameOf(reference.path)) || nameOf(reference.path).startsWith(".") ? reference : undefined;
};

/** A path without the `./` in front, which a listing of the folder never has. */
export const plainPath = (path: string): string => path.replace(DOT_SLASH, "");

/** Whether a path is one on the computer, not one in the agent's folder. */
export const isWholePath = (path: string): boolean => path.startsWith("/") || WINDOWS_DRIVE.test(path);

/** The folder of a thread's own git worktree, which the desktop app names itself (`<folder>.neore-worktrees/<id>`). */
const WORKTREE_FOLDER = /\.neore-worktrees\/[\da-f]{8}$/u;

/**
 * Whether the whole path `path` is the file `relative` of the agent's folder, as far as its name tells: what comes before `relative` ends in the
 * folder's own name, or is a worktree the app made. The page does not know where the folder is, and another repository can hold a file of
 * the same name.
 */
export const isInFolder = (path: string, relative: string, folderName: string | undefined): boolean => {
    const root = path.slice(0, -relative.length - 1);

    return WORKTREE_FOLDER.test(root) || (folderName !== undefined && folderName !== "" && nameOf(root) === folderName);
};

/**
 * Those of `known` (paths from the folder's root) that `path` can mean: the very one, or the ones it is the end of (`button.tsx` for
 * `src/button.tsx`), or, for a whole path on the computer, the ones that are the end of it.
 */
export const filesMeant = (path: string, known: ReadonlyArray<string>): string[] => {
    const wanted = plainPath(path);
    const exact = known.filter((candidate) => candidate === wanted);

    if (exact.length > 0) {
        return exact;
    }

    if (isWholePath(wanted)) {
        const ends = known.filter((candidate) => wanted.endsWith(`/${candidate}`));
        // The longest is the nearest to the folder's own path: `/repo/web/src/a.ts` is `web/src/a.ts`, not another `a.ts` at the top.
        const longest = Math.max(0, ...ends.map((candidate) => candidate.length));

        return ends.filter((candidate) => candidate.length === longest);
    }

    return known.filter((candidate) => candidate.endsWith(`/${wanted}`));
};
