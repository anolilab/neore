import { describe, expect, it, vi } from "vitest";

import { KEY, makeHandoffWorld, REMOTE } from "../testing/handoff-world";
import { git, hermeticGit, useMoveHome } from "../testing/move-world";
import { repoKeyOf, RepoKeys } from "./repo-key";

useMoveHome();

const answering = (body: unknown, status = 200) => vi.fn(async (_url: unknown, _init?: { body?: string }) => Response.json(body, { status }));

const keysWith = (fetched: ReturnType<typeof answering>, deviceId: () => string | undefined = () => "device-1", now = () => 5): RepoKeys =>
    new RepoKeys({ deviceId, endpoint: new URL("https://backend.test/hosts/repo-key"), fetch: fetched as unknown as typeof fetch, git: hermeticGit, now, sign: (payload) => `sig:${payload}` });

describe(RepoKeys, () => {
    it("names each folder's repository by its hash alone, and leaves out a folder that is not a repository's top or has no address of a host", async () => {
        const world = makeHandoffWorld();
        const local = world.otherClone("local");

        git(local, "config", "remote.origin.url", world.bare);

        const fetched = answering({ key: KEY, offers: true });
        const found = await keysWith(fetched).ofFolders([
            { folderId: "f1", folderPath: world.folder },
            { folderId: "f2", folderPath: `${world.folder}/src` },
            { folderId: "f3", folderPath: world.parent },
            { folderId: "f4", folderPath: local },
        ]);

        expect(found).toStrictEqual({ f1: repoKeyOf(KEY, REMOTE) });
        expect(JSON.stringify(found)).not.toContain("acme");
        // What is asked names the computer and nothing of any folder.
        expect(JSON.parse(fetched.mock.calls[0]?.[1]?.body ?? "")).toMatchObject({ payload: JSON.stringify({ check: "repo_key", deviceId: "device-1", issuedAt: 5, kind: "turn", v: 1 }) });
    });

    it("names no folder for an account the backend wants none of, and asks again later, while the key is there for a delete", async () => {
        const world = makeHandoffWorld();
        const folders = [{ folderId: "f1", folderPath: world.folder }];
        let now = 0;
        const fetched = answering({ key: KEY, offers: false });
        const keys = keysWith(fetched, undefined, () => now);

        await expect(keys.ofFolders(folders)).resolves.toStrictEqual({});
        await expect(keys.key()).resolves.toBe(KEY);
        await keys.ofFolders(folders);
        expect(fetched).toHaveBeenCalledTimes(1);

        now = 31 * 60_000;
        fetched.mockImplementation(async () => Response.json({ key: KEY, offers: true }));
        await expect(keys.ofFolders(folders)).resolves.toStrictEqual({ f1: repoKeyOf(KEY, REMOTE) });
    });

    it("says it does not know, and not that there are none, when the backend does not answer or knows no flag at the moment", async () => {
        const world = makeHandoffWorld();
        const folders = [{ folderId: "f1", folderPath: world.folder }];
        let now = 0;
        const fetched = answering({ key: KEY, offers: true });
        const keys = keysWith(fetched, undefined, () => now);

        await expect(keysWith(answering({ error: "down" }, 500)).ofFolders(folders)).resolves.toBeUndefined();
        await expect(keys.ofFolders(folders)).resolves.toStrictEqual({ f1: repoKeyOf(KEY, REMOTE) });

        now = 31 * 60_000;
        fetched.mockImplementationOnce(async () => Response.json({ key: KEY }));
        await expect(keys.ofFolders(folders)).resolves.toBeUndefined();
        fetched.mockImplementationOnce(async () => Response.json({ error: "down" }, { status: 503 }));
        await expect(keys.ofFolders(folders)).resolves.toBeUndefined();
        // The key itself is there all the while, for a delete.
        await expect(keys.key()).resolves.toBe(KEY);
        await expect(keys.ofFolders(folders)).resolves.toStrictEqual({ f1: repoKeyOf(KEY, REMOTE) });
    });

    it("asks for the key once per pairing, and holds none of another pairing or of an answer that is not one", async () => {
        let device: string | undefined = "device-1";
        const fetched = answering({ key: KEY });
        const keys = keysWith(fetched, () => device);

        await expect(keys.key()).resolves.toBe(KEY);
        await keys.key();
        expect(fetched).toHaveBeenCalledTimes(1);

        device = "device-2";
        await keys.key();
        expect(fetched).toHaveBeenCalledTimes(2);

        device = undefined;
        await expect(keys.key()).resolves.toBeUndefined();
        await expect(keysWith(answering({ key: "short" })).key()).resolves.toBeUndefined();
        await expect(keysWith(answering({ error: "refused" }, 403)).key()).resolves.toBeUndefined();
    });
});
