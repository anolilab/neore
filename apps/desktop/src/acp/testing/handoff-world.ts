import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Git, GitResult } from "../commit";
import type { HandoffEnvironment } from "../handoff/environment";
import { repoKeyOf } from "../handoff/repo-key";
import type { HandoffRequest } from "../handoff/types";
import type { MoveWorld } from "./move-world";
import { git, hermeticGit, makeMoveWorld } from "./move-world";

export const REMOTE = "https://github.com/acme/app.git";
export const KEY = "5e".repeat(32);
export const HANDOFF_ID = "11223344";
export const HANDOFF_BRANCH = `neore/handoff/${HANDOFF_ID}`;

export interface HandoffWorld extends MoveWorld {
    /** The bare repository {@link REMOTE} stands for: a folder of the test, never a network address. */
    bare: string;
    handoff: HandoffEnvironment;
    /** A second clone of the remote, as another computer has one. */
    otherClone: (name: string) => string;
    /** The steps that sent something to the remote. */
    pushes: () => string[][];
    /** The arguments of every step that would have talked to the remote. */
    remoteSteps: string[][];
    repoKey: string;
    requestOf: (mode: HandoffRequest["mode"], extra?: Partial<HandoffRequest>) => HandoffRequest;
    scratch: string;
    /** The address git is given in place of {@link REMOTE}, which it treats as a server's. */
    served: string;
}

const TALKS = new Set(["fetch", "ls-remote", "push"]);

/** A move's world whose `origin` is a github address, answered by a bare repository in the test's own folder. */
export const makeHandoffWorld = (): HandoffWorld => {
    const world = makeMoveWorld();
    const bare = path.join(world.parent, "remote.git");
    const scratch = path.join(world.parent, "data", "handoff");
    const pushes = path.join(world.parent, "data", "handoff-pushes");
    const served = `file://${bare}`;
    const remoteSteps: string[][] = [];

    mkdirSync(bare);
    git(bare, "init", "-q", "--bare", "-b", "main");
    world.git("push", "-q", bare, "main");
    world.git("remote", "add", "origin", REMOTE);
    world.git("update-ref", "refs/remotes/origin/main", "HEAD");

    const redirected: Git = async (args, options) => {
        if (args.every((argument) => !TALKS.has(argument))) {
            return await hermeticGit(args, options);
        }

        remoteSteps.push([...args]);

        return await hermeticGit(["-c", "protocol.file.allow=always", ...args.map((argument) => (argument === REMOTE ? served : argument))], options);
    };
    const repoKey = repoKeyOf(KEY, REMOTE) as string;

    return {
        ...world,
        bare,
        handoff: { ...world.env, git: redirected, key: async () => KEY, pushes, scratch },
        otherClone: (name) => {
            const folder = path.join(world.parent, name);

            git(world.parent, "clone", "-q", bare, folder);
            git(folder, "config", "remote.origin.url", REMOTE);

            return folder;
        },
        pushes: () => remoteSteps.filter((step) => step.includes("push")),
        remoteSteps,
        repoKey,
        requestOf: (mode, extra = {}) => {
            return { folderId: "folder-1", folderPath: world.folder, mode, repoKey, sessionId: "session-1", ...extra };
        },
        scratch,
        served,
    };
};

/** Installs a hook of this name that leaves a file when it runs, and returns that file's path. */
export const markingHook = (world: HandoffWorld, name: string): string => {
    const marker = path.join(world.parent, `${name}-ran`);

    writeFileSync(path.join(world.folder, ".git", "hooks", name), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });

    return marker;
};

/** The same handoff, with `act` run right before the first git step that has this argument: what somebody else does on the computer meanwhile. */
export const interrupted = (world: HandoffWorld, argument: string, act: () => void): HandoffEnvironment => {
    let done = false;

    return {
        ...world.handoff,
        git: async (args, options) => {
            if (!done && args.includes(argument)) {
                done = true;
                act();
            }

            return await (world.handoff.git as Git)(args, options);
        },
    };
};

/** The same handoff, with a push that lands and whose end is then what `end` says. */
export const unheardPush = (world: HandoffWorld, end: () => Promise<GitResult>): HandoffEnvironment => {
    return {
        ...world.handoff,
        git: async (args, options) => {
            const result = await (world.handoff.git as Git)(args, options);

            return args.includes("push") ? await end() : result;
        },
    };
};
