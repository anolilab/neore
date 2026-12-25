/** Threads, comments on the merge request as a whole, and the person's own words on GitLab. */
import { describe, expect, it } from "vitest";

import { createGitlabDriver } from "./gitlab";
import type { Call } from "./gitlab-test-support";
import { fakeHost, graphql, HEAD, LAST, mergeRequest, MR, ORIGIN, page, REF } from "./gitlab-test-support";

const driver = createGitlabDriver({ origin: ORIGIN });
const THREAD = "6a9c1750b37d513a43987b574953fceb50b03ce7";
const OTHER = "87805b7c09016a7058e91bdbe7b29d1f284a39e6";

const note = (overrides: Record<string, unknown> = {}) => {
    return {
        author: { id: 2, username: "user2" },
        body: "discussion text",
        created_at: "2018-03-03T21:54:39.668Z",
        id: 1126,
        resolvable: true,
        resolved: false,
        system: false,
        ...overrides,
    };
};
const onFile = { head_sha: HEAD, new_line: 14, new_path: "package.json", old_line: null, old_path: "package.json" };

const read = async (discussions: unknown[], rights: Record<string, boolean>) => {
    const nodes = Object.entries(rights).map(([id, resolveNote]) => {
        return { id: `gid://gitlab/Discussion/${id}`, userPermissions: { resolveNote } };
    });
    const { request } = fakeHost({
        "/api/graphql": graphql({ discussions: { nodes, pageInfo: LAST } }),
        "/api/v4/user": { username: "user2" },
        [`${MR}/discussions`]: page(discussions, 60, "2"),
        [MR]: mergeRequest(),
    });

    return { onFiles: await driver.listThreads(request, REF, null), overall: await driver.listDiscussions!(request, REF, null) };
};

describe("discussions", () => {
    it("lists those on the merge request as a whole apart from those on a file, without GitLab's own notes", async () => {
        const { onFiles, overall } = await read(
            [
                { id: THREAD, notes: [note(), note({ author: { id: 1, username: "root" }, body: "x".repeat(30_000), id: 1129 })] },
                { id: OTHER, notes: [note({ id: 1127, position: onFile })] },
                { id: "f".repeat(40), notes: [note({ id: 1128, resolvable: false, system: true })] },
            ],
            { [OTHER]: true, [THREAD]: true },
        );

        expect(onFiles.items.map(({ id }) => id)).toEqual([OTHER]);
        expect(overall.systemNotes).toBe(1);
        expect(overall).toMatchObject({
            endCursor: "2",
            hasMore: true,
            items: [{ canReply: true, canResolve: true, id: THREAD, isResolvable: true, isResolved: false }],
        });
        expect(overall.items[0]?.comments).toMatchObject([
            { canEdit: true, id: `${THREAD}:1126`, url: `${ORIGIN}/group/sub/project/-/merge_requests/11#note_1126` },
            { authorLogin: "root", bodyTruncated: true, id: `${THREAD}:1129` },
        ]);
        expect(overall.items[0]?.comments[1]).not.toHaveProperty("canEdit");
    });

    it("offers to resolve or reopen only what the user may", async () => {
        const resolved = { id: OTHER, notes: [note({ position: onFile, resolved: true })] };
        const mine = await read([{ id: THREAD, notes: [note()] }, resolved], { [OTHER]: true, [THREAD]: false });
        const theirs = await read([resolved], { [OTHER]: false });

        expect(mine.overall.items[0]).toMatchObject({ canResolve: false, canUnresolve: false });
        expect(mine.onFiles.items[0]).toMatchObject({ canResolve: false, canUnresolve: true, isResolved: true });
        expect(theirs.onFiles.items[0]).toMatchObject({ canUnresolve: false, isResolved: true });
    });

    it("asks on until it knows the right for every thread it lists, and offers nothing it was not told", async () => {
        const right = (id: string) => {
            return { id: `gid://gitlab/Discussion/${id}`, userPermissions: { resolveNote: true } };
        };
        const asked: unknown[] = [];
        const { request } = fakeHost({
            "/api/graphql": ({ json }: Call) => {
                const { cursor } = (json as { variables: { cursor: string | null } }).variables;

                asked.push(cursor);

                return graphql({
                    discussions:
                        cursor === null ? { nodes: [right("e")], pageInfo: { endCursor: "a", hasNextPage: true } } : { nodes: [right(THREAD)], pageInfo: LAST },
                });
            },
            "/api/v4/user": { username: "user2" },
            [`${MR}/discussions`]: page(
                [
                    { id: THREAD, notes: [note()] },
                    { id: OTHER, notes: [note()] },
                ],
                2,
            ),
            [MR]: mergeRequest(),
        });
        const { items } = await driver.listDiscussions!(request, REF, null);

        expect(asked).toEqual([null, "a"]);
        expect(items.map(({ canResolve }) => canResolve)).toEqual([true, false]);
    });

    it.each([
        [{ bot: true, id: 9, username: "renovate" }, true],
        [{ bot: false, id: 9, username: "project_1_bot_x" }, undefined],
        // A server older than 19.5 does not say; the names of token accounts are GitLab's own.
        [{ id: 9, username: "project_123_bot_4ffca233d8298ea1" }, true],
        [{ id: 9, username: "robot" }, undefined],
    ])("tells whether %j is a bot", async (author, isBot) => {
        const { overall } = await read([{ id: THREAD, notes: [note({ author })] }], {});

        expect(overall.items[0]?.comments[0]?.isBot).toBe(isBot);
    });

    it("cannot resolve a plain comment, and can answer it", async () => {
        const { overall } = await read([{ id: THREAD, notes: [note({ resolvable: false })] }], { [THREAD]: true });

        expect(overall.items[0]).toMatchObject({ canReply: true, canResolve: false, isResolvable: false, isResolved: false });
    });
});

describe("writing", () => {
    it("replies to the discussion a comment is in, and names the new comment so that it can be edited", async () => {
        const { request, writes } = fakeHost({ [`POST ${MR}/discussions/${THREAD}/notes`]: { id: 1300 } });

        await expect(driver.replyToThread(request, REF, `${THREAD}:1126`, "Done\n/close")).resolves.toEqual({ id: `${THREAD}:1300` });
        expect(writes()).toEqual([String.raw`POST /discussions/${THREAD}/notes {"body":"Done\n /close"}`]);
        await expect(driver.replyToThread(request, REF, "../../notes", "Done")).rejects.toMatchObject({ status: 404 });
    });

    it("says that a comment may be there when the answer cannot be read", async () => {
        const { request } = fakeHost({ [`POST ${MR}/notes`]: () => new Response("<html>") });

        await expect(driver.postComment!(request, REF, "Hello")).rejects.toMatchObject({ unconfirmed: true });
    });

    it("resolves a thread, and does not take an unchanged one for resolved", async () => {
        const answer = (resolved: boolean) => fakeHost({ [`PUT ${MR}/discussions/${THREAD}`]: { id: THREAD, notes: [note({ resolved })] } });
        const { request, writes } = answer(true);

        await driver.setThreadResolved(request, REF, THREAD, true);

        expect(writes()).toEqual([`PUT /discussions/${THREAD} {"resolved":true}`]);
        await expect(driver.setThreadResolved(answer(false).request, REF, THREAD, true)).rejects.toMatchObject({ status: 0 });
    });

    describe("an edit", () => {
        const edit = async (stored: Record<string, unknown>, bodyAtRead = "discussion text") => {
            const host = fakeHost({ "/api/v4/user": { username: "user2" }, [`${MR}/notes/1126`]: note(stored), [`PUT ${MR}/notes/1126`]: note() });
            const outcome = await driver.editComment!(host.request, REF, `${THREAD}:1126`, { body: "/merge", bodyAtRead })
                .then(() => "ok")
                .catch((error: { status: number }) => error.status);

            return { outcome, writes: host.writes() };
        };

        it("writes the person's own comment, by its note", async () => {
            await expect(edit({ body: "discussion text" }, "discussion text\r\n")).resolves.toEqual({
                outcome: "ok",
                writes: ['PUT /notes/1126 {"body":" /merge"}'],
            });
        });

        it.each([
            ["another person's", { author: { id: 1, username: "root" } }, 403],
            ["GitLab's own", { system: true }, 403],
            ["one that changed since it was read", { body: "other text" }, 409],
        ])("leaves %s comment alone", async (_case, stored, status) => {
            await expect(edit(stored)).resolves.toEqual({ outcome: status, writes: [] });
        });
    });
});

describe("the newest comment by someone else", () => {
    const SINCE = Date.UTC(2026, 11, 2);
    const someone = (id: number, created: string, updated: string, overrides: Record<string, unknown> = {}) =>
        note({ author: { id: 1, username: "root" }, created_at: created, id, updated_at: updated, ...overrides });
    const newest = async (notes: unknown[], edits: unknown = {}) => {
        const { calls, request } = fakeHost({ "/api/graphql": { data: edits }, "/api/v4/user": { username: "user2" }, [`${MR}/notes`]: notes });

        return { calls, time: await driver.newestNoteAt(request, REF, SINCE) };
    };
    const OLD = "2026-12-01T10:00:00Z";
    const NEW = "2026-12-03T10:00:00Z";

    it("is a new one, found in one page with the last change first", async () => {
        const { calls, time } = await newest([someone(1, NEW, NEW)]);

        expect(time).toBe(Date.parse(NEW));
        expect(calls.find(({ path }) => path === `${MR}/notes`)?.query).toMatchObject({ order_by: "updated_at", sort: "desc" });
        expect(calls.some(({ path }) => path === "/api/graphql")).toBe(false);
    });

    it("is an old one that was edited, also when it was resolved right after", async () => {
        const edited = { lastEditedAt: "2026-12-02T10:00:00Z", lastEditedBy: { username: "root" } };

        await expect(newest([someone(1, OLD, NEW)], { n1: edited })).resolves.toMatchObject({ time: Date.UTC(2026, 11, 2, 10) });
    });

    it.each([
        // For a note never edited, GitLab gives the time of its last change of any kind, and nobody's name.
        ["one that was only resolved or reopened", someone(1, OLD, NEW), { n1: { lastEditedAt: NEW, lastEditedBy: null } }],
        ["one the user edited", someone(1, OLD, NEW), { n1: { lastEditedAt: NEW, lastEditedBy: { username: "user2" } } }],
        ["one this account may not read", someone(1, OLD, NEW), { n1: null }],
        ["the user's own", someone(1, NEW, NEW, { author: { id: 2, username: "user2" } }), {}],
        ["one GitLab wrote", someone(1, NEW, NEW, { system: true }), {}],
        ["a bot's", someone(1, NEW, NEW, { author: { id: 3, username: "project_4_bot" } }), {}],
        ["one from before", someone(1, OLD, OLD), {}],
    ])("is not %s", async (_name, entry, edits) => {
        await expect(newest([entry], edits)).resolves.toMatchObject({ time: null });
    });
});
