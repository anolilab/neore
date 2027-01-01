import { lstat } from "node:fs/promises";

import type { BaseRequest } from "./base/fetch";
import type { BaseFetch } from "./base/note";
import { baseNote } from "./base/note";
import type { StartHandoff, StartWorktree } from "./commands";
import type { Fetched, Received } from "./handoff/receive";
import { ReceiveFailed } from "./handoff/receive";
import type { AcpView, AcpWorktree } from "./types";
import type { ContainerIdentity, CreateRequest, CreateResult } from "./worktree";
import { bringBack, createWorktree, removeWorktree, settleRemoval, WORKTREE_PHRASES, WorktreeRefused } from "./worktree";
import { placesTaken, registeredWorktree } from "./worktree-registry";

/**
 * The phrases the core refuses a start or a registration with (`acp_worktree.rs`). The backend keeps the same texts in its fixed list
 * (`backend/lunora/acp/lib/worktree.ts`); a test pins both to the Rust file. Any other text from the core is not kept.
 */
export const CORE_PHRASES = [
    "a start's worktree is not valid",
    "that worktree belongs to another thread",
    "too many worktrees; remove one first",
    "worktrees are not available on a server",
    "worktrees are off for that folder",
] as const;

const CORE_PHRASE_SET: ReadonlySet<string> = new Set(CORE_PHRASES);

/** The part of the core a start in a worktree uses. Only the main process reaches the registry. */
export interface WorktreeStartCore {
    acpSessionRoot: (agentKey: string, folderId: string, worktreeId?: string) => string;
    acpView: () => string;
    acpWorktreeRegister: (request: string) => string;
    acpWorktreeRemoving: (folderId: string, id: string, isRemoving: boolean) => boolean;
    acpWorktreeUnregister: (folderId: string, id: string) => boolean;
}

/** What a start that asks for a worktree names: the approved folder (by the core's own record) and the thread's worktree. */
export interface WorktreeStartRequest {
    agentKey: string;
    folderId: string;
    /** The approved folder's path, from the core's approval. It is where the worktree is made beside; a session with a worktree never runs here. */
    folderPath: string;
    threadId: string;
    worktree: StartWorktree;
}

export interface WorktreeStartDependencies {
    /** What the fetch before a new worktree came to ({@link fetchNewBase}). */
    baseFetch?: BaseFetch;
    /** The start brings text others wrote: the core keeps the folder's last places from it. */
    bringsOthersText?: boolean;
    create?: (request: CreateRequest) => Promise<CreateResult>;
    isFolder?: (path: string) => Promise<boolean>;
    /** The start is a run's that nobody is there for: a worktree it makes goes by itself once it holds nothing of its own. */
    isUnattended?: boolean;
    /** Told that this start made a checkout: a new worktree, or one made again from the thread's branch. Never for a folder that was there. */
    onNewCheckout?: () => void;
    /** Given the line that says why a new worktree starts from a commit that is not the newest (`CreateResult.startNote`). */
    onStartNote?: (note: string) => void;
    remove?: typeof removeWorktree;
    /** The work another computer pushed, fetched before ({@link fetchWork}); a start that needs some and comes without is refused. */
    work?: Fetched;
}

/** The worktree could not be made or found, with the one phrase that may leave this computer. No session was started. */
export class WorktreeStartFailed extends Error {
    public readonly phrase: string;

    public constructor(phrase: string) {
        super(phrase);
        this.name = "WorktreeStartFailed";
        this.phrase = phrase;
    }
}

/**
 * Where the session works: the thread's worktree, or the approved folder itself when the folder is not a repository with a commit (the
 * session then says it did not use a worktree). Nothing else: a start that asked for a worktree and could not have one throws
 * {@link WorktreeStartFailed}, and its caller starts no agent.
 */
export type StartFolder = { branch: string; folder: string; kind: "worktree" } | { folder: string; kind: "folder"; reason: "no_commits" | "not_a_repository" };

const defaultIsFolder = async (path: string): Promise<boolean> => {
    try {
        const found = await lstat(path);

        return found.isDirectory();
    } catch {
        return false;
    }
};

/** The phrase a failure of the engine or the core becomes: one of the fixed lists, else the generic git one. */
const phraseOf = (error: unknown): string => {
    if (error instanceof WorktreeRefused || error instanceof ReceiveFailed) {
        return error.message;
    }

    const text = error instanceof Error ? error.message : "";

    if (CORE_PHRASE_SET.has(text)) {
        return text;
    }

    // The core says the container is not the one the app made with its code, not a sentence.
    return text === "container_foreign" ? WORKTREE_PHRASES.container_foreign : WORKTREE_PHRASES.git_failed;
};

const containerOf = (known: AcpWorktree | undefined): ContainerIdentity | undefined => (known === undefined ? undefined : { dev: known.containerDev, ino: known.containerIno });

/**
 * Finds what the app stopped in the middle of. A folder that an undo left under its other name is still the thread's: it is never taken for one that is
 * gone. One whose removal was begun is the thread's again once git deletes no more and all of it is there: until then it is no place to work in.
 */
const findAgain = async (known: AcpWorktree, folderPath: string, core: WorktreeStartCore): Promise<void> => {
    const request = { container: { dev: known.containerDev, ino: known.containerIno }, folderPath, id: known.id };

    try {
        await bringBack(request);
    } catch (error) {
        throw new WorktreeStartFailed(phraseOf(error));
    }

    if (known.removing !== true) {
        return;
    }

    const state = await settleRemoval(request);

    if (state === "leftovers" || state === "waiting") {
        throw new WorktreeStartFailed(state === "leftovers" ? WORKTREE_PHRASES.not_a_worktree : WORKTREE_PHRASES.git_failed);
    }

    if (state === "whole") {
        core.acpWorktreeRemoving(known.folderId, known.id, false);
    }
};

/**
 * The approved folder in a worktree's place, for one that is no repository with a commit. It would not hold the work a start names, so such a start fails,
 * and so does one that takes nothing but a worktree.
 */
const inFolder = (folder: string, reason: "no_commits" | "not_a_repository", received: Received | undefined, { only }: StartWorktree): StartFolder => {
    if (only === true) {
        throw new WorktreeStartFailed(WORKTREE_PHRASES.no_repository);
    }

    if (received !== undefined) {
        throw new WorktreeStartFailed(WORKTREE_PHRASES.git_failed);
    }

    return { folder, kind: "folder", reason };
};

/**
 * Fetches the work a start names, over the network, so it is called before the folder's lock is taken; {@link resolveStartFolder} looks again under it.
 * None when the thread has a branch of its own there, which holds that work and whatever came after.
 */
export const fetchWork = async (
    { folderId, folderPath, worktree }: StartFolderRequest,
    core: Pick<WorktreeStartCore, "acpView">,
    receive: (folderPath: string, handoff: StartHandoff) => Promise<Fetched>,
): Promise<Fetched | undefined> => {
    if (worktree?.handoff === undefined || (worktree.branch ?? registeredWorktree(JSON.parse(core.acpView()) as AcpView, folderId, worktree.id)?.branch) !== undefined) {
        return undefined;
    }

    try {
        return await receive(folderPath, worktree.handoff);
    } catch (error) {
        throw new WorktreeStartFailed(phraseOf(error));
    }
};

/**
 * Fetches the branch a NEW worktree starts from, over the network, so it too is called before the folder's lock is taken. None for a start that has a
 * commit of its own to start from: the thread's branch, the branch a fork is of, or the work of another computer. None with the folder's switch off.
 */
export const fetchNewBase = async (
    { folderId, folderPath, worktree }: StartFolderRequest,
    core: Pick<WorktreeStartCore, "acpView">,
    fetchBranch: (request: BaseRequest) => Promise<BaseFetch | undefined>,
): Promise<BaseFetch | undefined> => {
    if (worktree === undefined || (worktree.baseBranch ?? worktree.branch ?? worktree.handoff) !== undefined) {
        return undefined;
    }

    const view = JSON.parse(core.acpView()) as AcpView;

    if (registeredWorktree(view, folderId, worktree.id) !== undefined || view.startFromLocal?.includes(folderId) === true) {
        return undefined;
    }

    return await fetchBranch({ folderPath, startBranches: worktree.startBranches ?? [] });
};

/** The fetched work on a local branch, for a start that names some and whose thread has no branch of its own yet. */
const placeWork = async (handoff: StartHandoff | undefined, ownBranch: string | undefined, work: Fetched | undefined): Promise<Received | undefined> => {
    if (handoff === undefined || ownBranch !== undefined) {
        return undefined;
    }

    try {
        if (work === undefined) {
            throw new ReceiveFailed("fetch_failed");
        }

        return await work.place();
    } catch (error) {
        throw new WorktreeStartFailed(phraseOf(error));
    }
};

/** What the core judged when the start came can have been taken back while something was fetched: then nothing is made, not even a branch. */
const requireApproved = (view: AcpView, { agentKey, folderId }: WorktreeStartRequest): void => {
    if (view.consents.every((consent) => !(consent.agentKey === agentKey && consent.folderId === folderId))) {
        throw new WorktreeStartFailed(WORKTREE_PHRASES.folder_not_approved);
    }

    if (view.folderFeatures?.[folderId]?.worktrees !== true) {
        throw new WorktreeStartFailed("worktrees are off for that folder");
    }
};

/** What the chat is told of the commit a new branch starts from: why it is not the newest one, and for one of several chats with the same task which it is. */
const noteOf = (created: Extract<CreateResult, { status: "created" }>, { only }: StartWorktree, ownBranch: string | undefined): string | undefined =>
    created.startNote ?? (only === true && ownBranch === undefined ? baseNote(created.base) : undefined);

/** Says that this start made a checkout, and what there is to say of the commit it starts from. */
const tellMade = (note: string | undefined, { onNewCheckout, onStartNote }: WorktreeStartDependencies): void => {
    onNewCheckout?.();

    if (note !== undefined) {
        onStartNote?.(note);
    }
};

/** What the core is told of a checkout this start made, as `WorktreeRegistration` in `acp_worktree.rs` reads it. */
const registrationOf = (
    { branch, container }: Extract<CreateResult, { status: "created" }>,
    { folderId, threadId, worktree }: WorktreeStartRequest,
    { bringsOthersText, isUnattended }: Pick<WorktreeStartDependencies, "bringsOthersText" | "isUnattended">,
): string =>
    JSON.stringify({
        branch,
        ...(bringsOthersText === true && { bringsOthersText: true }),
        containerDev: container.dev,
        containerIno: container.ino,
        folderId,
        id: worktree.id,
        ...(worktree.run !== undefined && { runId: worktree.run }),
        threadId,
        ...(isUnattended === true && { unattended: true }),
    });

/**
 * Finds or makes the worktree a start asked for, registers it with the core, and returns the folder the agent runs in (the core's own path for
 * it, `acpSessionRoot`, never one built here). A worktree this thread already has is reused when its folder is there, and made again from its
 * branch when it is not (the branch is the thread's work; the folder is only a checkout of it).
 */
export const resolveStartFolder = async (request: WorktreeStartRequest, core: WorktreeStartCore, dependencies: WorktreeStartDependencies = {}): Promise<StartFolder> => {
    const { agentKey, folderId, folderPath, threadId, worktree } = request;
    const view = JSON.parse(core.acpView()) as AcpView;
    const known = registeredWorktree(view, folderId, worktree.id);

    // The core refused this already when it judged the start; a registry that says otherwise now is not a worktree to start in.
    if (known !== undefined && known.threadId !== threadId) {
        throw new WorktreeStartFailed("that worktree belongs to another thread");
    }

    const siblings = (view.worktrees ?? []).filter((candidate) => candidate.folderId === folderId && candidate.id !== worktree.id);

    if (known !== undefined) {
        await findAgain(known, folderPath, core);
    }

    if (known !== undefined && (await (dependencies.isFolder ?? defaultIsFolder)(known.path))) {
        return { branch: known.branch, folder: core.acpSessionRoot(agentKey, folderId, worktree.id), kind: "worktree" };
    }

    // The folder of the thread's worktree is gone (removed, or moved away): the entry goes, and a new checkout is made from its branch.
    if (known !== undefined) {
        core.acpWorktreeUnregister(folderId, worktree.id);
    }

    const container = containerOf(known ?? siblings[0]);
    const ownBranch = worktree.branch ?? known?.branch;
    const received = await placeWork(worktree.handoff, ownBranch, dependencies.work);
    const baseBranch = received?.branch ?? worktree.baseBranch;
    let created: CreateResult;

    requireApproved(view, request);

    try {
        created = await (dependencies.create ?? createWorktree)({
            ...(baseBranch !== undefined && { baseBranch }),
            baseFetch: dependencies.baseFetch,
            ...(container !== undefined && { container }),
            folderPath,
            id: worktree.id,
            live: placesTaken(siblings),
            ...(ownBranch !== undefined && { ownBranch }),
            ...(worktree.startBranches !== undefined && { startBranches: worktree.startBranches }),
        });
    } catch (error) {
        throw new WorktreeStartFailed(phraseOf(error));
    }

    if (created.status === "not_created") {
        return inFolder(folderPath, created.reason, received, worktree);
    }

    try {
        core.acpWorktreeRegister(registrationOf(created, request, dependencies));
    } catch (error) {
        // Made but not registered, so no session may run there: the clean folder is taken away again (best effort; the branch stays).
        try {
            await (dependencies.remove ?? removeWorktree)({ container: created.container, folderPath, id: worktree.id });
        } catch {
            // The refusal below is the answer; a folder left behind is listed nowhere and is the person's to delete.
        }

        throw new WorktreeStartFailed(phraseOf(error));
    }

    await received?.drop();
    tellMade(noteOf(created, worktree, ownBranch), dependencies);

    return { branch: created.branch, folder: core.acpSessionRoot(agentKey, folderId, worktree.id), kind: "worktree" };
};

/** What a start command names (`AcpCommand` `start`): the approved folder by its id and path, and the worktree when the start asks for one. */
export interface StartFolderRequest {
    agentKey: string;
    folderId: string;
    folderPath: string;
    threadId: string;
    worktree?: StartWorktree;
}

/**
 * The folder a start's agent runs in: the approved folder for a start that asked for no worktree, the thread's worktree (or, for a folder that
 * is no repository with a commit, the approved folder itself, as the session then records, unless the start takes `only` a worktree) for one that did. The one place a start's folder is
 * chosen: a start that asked for a worktree gets no other answer than this function's, and its failure starts no agent. A server's start never
 * takes one (its files are on another machine, and the core refuses it too).
 */
export const startFolderOf = async (
    start: StartFolderRequest,
    core: WorktreeStartCore,
    options: WorktreeStartDependencies & { onServer?: boolean } = {},
): Promise<string> => {
    const { worktree } = start;

    if (worktree === undefined) {
        return start.folderPath;
    }

    if (options.onServer === true) {
        throw new WorktreeStartFailed("worktrees are not available on a server");
    }

    const started = await resolveStartFolder({ agentKey: start.agentKey, folderId: start.folderId, folderPath: start.folderPath, threadId: start.threadId, worktree }, core, options);

    return started.folder;
};
