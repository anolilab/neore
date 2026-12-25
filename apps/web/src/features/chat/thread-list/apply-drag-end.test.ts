import { describe, expect, it, vi } from "vitest";

import type { DragEndMutations } from "./apply-drag-end";
import applyDragEnd from "./apply-drag-end";
import type { ThreadGroup } from "./types";

const group = (title: string, threadIds: string[], projectId?: string): ThreadGroup =>
    ({
        projectId,
        threads: threadIds.map((threadId: string) => {
            return { threadId };
        }),
        title,
    }) as unknown as ThreadGroup;

const mutations = (): DragEndMutations & { [K in keyof DragEndMutations]: ReturnType<typeof vi.fn> } => {
    return {
        moveThreadToProject: vi.fn(async () => undefined),
        setThreadCollection: vi.fn(async () => undefined),
        updateProjectOrder: vi.fn(async () => undefined),
        updateThreadOrder: vi.fn(async () => undefined),
    };
};

const groups: ThreadGroup[] = [group("Alpha", ["a1", "a2"], "pA"), group("Beta", ["b1"], "pB"), group("Today", ["t1", "t2", "t3"])];

describe(applyDragEnd, () => {
    it("reorders project groups when one project group is dropped on another", async () => {
        const saved = mutations();

        await applyDragEnd({ id: "project-group-pB" }, { id: "project-group-pA" }, groups, saved);

        expect(saved.updateProjectOrder).toHaveBeenCalledWith({
            projectOrders: [
                { order: 0, projectId: "pB" },
                { order: 1, projectId: "pA" },
            ],
        });
        expect(saved.moveThreadToProject).not.toHaveBeenCalled();
    });

    it("saves nothing when a project group is dropped on itself or nowhere known", async () => {
        const saved = mutations();

        await applyDragEnd({ id: "project-group-pA" }, { id: "project-pA" }, groups, saved);
        await applyDragEnd({ id: "project-group-pA" }, { id: "t1" }, groups, saved);

        expect(saved.updateProjectOrder).not.toHaveBeenCalled();
        expect(saved.updateThreadOrder).not.toHaveBeenCalled();
    });

    it("moves a thread into the project whose container it is dropped on", async () => {
        const saved = mutations();

        await applyDragEnd({ id: "t1" }, { id: "project-pB" }, groups, saved);
        await applyDragEnd({ id: "a1" }, { data: { current: { projectId: "pB", type: "project-container" } }, id: 7 }, groups, saved);

        expect(saved.moveThreadToProject).toHaveBeenNthCalledWith(1, { projectId: "pB", threadId: "t1" });
        expect(saved.moveThreadToProject).toHaveBeenNthCalledWith(2, { projectId: "pB", threadId: "a1" });
    });

    it("does not move a thread onto the container of the project it is already in", async () => {
        const saved = mutations();

        await applyDragEnd({ id: "a1" }, { id: "project-pA" }, groups, saved);

        expect(saved.moveThreadToProject).not.toHaveBeenCalled();
    });

    it("moves a thread between projects, out of one, and into one when dropped on a thread of another group", async () => {
        const saved = mutations();

        await applyDragEnd({ id: "a1" }, { id: "b1" }, groups, saved);
        await applyDragEnd({ id: "a1" }, { id: "t2" }, groups, saved);
        await applyDragEnd({ id: "t1" }, { id: "b1" }, groups, saved);

        expect(saved.moveThreadToProject.mock.calls).toStrictEqual([
            [{ projectId: "pB", threadId: "a1" }],
            [{ projectId: undefined, threadId: "a1" }],
            [{ projectId: "pB", threadId: "t1" }],
        ]);
        expect(saved.updateThreadOrder).not.toHaveBeenCalled();
    });

    it("reads the project of a chat in To review from the chat, since the section lists project chats apart from their project", async () => {
        const saved = mutations();
        const review = {
            canDragOut: true,
            groupType: "toReview",
            threads: [{ projectId: "pA", threadId: "r1" }],
            title: "To review",
        } as unknown as ThreadGroup;

        // Its own project, by the container and by a chat in it: nothing to move.
        await applyDragEnd({ id: "r1" }, { id: "project-pA" }, [review, ...groups], saved);
        await applyDragEnd({ id: "r1" }, { id: "a1" }, [review, ...groups], saved);
        expect(saved.moveThreadToProject).not.toHaveBeenCalled();

        await applyDragEnd({ id: "r1" }, { id: "b1" }, [review, ...groups], saved);
        await applyDragEnd({ id: "r1" }, { id: "t1" }, [review, ...groups], saved);
        expect(saved.moveThreadToProject.mock.calls).toEqual([[{ projectId: "pB", threadId: "r1" }], [{ projectId: undefined, threadId: "r1" }]]);
    });

    it("reorders threads within one group", async () => {
        const saved = mutations();

        await applyDragEnd({ id: "t3" }, { id: "t1" }, groups, saved);

        expect(saved.updateThreadOrder).toHaveBeenCalledWith({
            threadOrders: [
                { order: 0, threadId: "t3" },
                { order: 1, threadId: "t1" },
                { order: 2, threadId: "t2" },
            ],
        });
    });

    describe("Recent, which stands for several date sections", () => {
        const recent = {
            orderBlocks: [
                [{ threadId: "n1" }, { threadId: "n2" }],
                [{ threadId: "w1" }, { threadId: "w2" }, { threadId: "w3" }],
            ],
            threads: [{ threadId: "n1" }, { threadId: "n2" }, { threadId: "w1" }, { threadId: "w2" }, { threadId: "w3" }],
            title: "Recent",
        } as unknown as ThreadGroup;

        it("writes the order of the one date section both chats are in, and no other", async () => {
            const saved = mutations();

            await applyDragEnd({ id: "w3" }, { id: "w1" }, [recent], saved);

            expect(saved.updateThreadOrder).toHaveBeenCalledWith({
                threadOrders: [
                    { order: 0, threadId: "w3" },
                    { order: 1, threadId: "w1" },
                    { order: 2, threadId: "w2" },
                ],
            });
        });

        it("saves nothing for a drop between date sections", async () => {
            const saved = mutations();

            await applyDragEnd({ id: "n2" }, { id: "w2" }, [recent], saved);

            expect(saved.updateThreadOrder).not.toHaveBeenCalled();
        });
    });

    it("saves nothing for a thread dropped on an unknown target", async () => {
        const saved = mutations();

        await applyDragEnd({ id: "t1" }, { id: "missing" }, groups, saved);

        expect(saved.moveThreadToProject).not.toHaveBeenCalled();
        expect(saved.updateThreadOrder).not.toHaveBeenCalled();
    });

    it("rejects when the save fails, so the list can report it", async () => {
        const saved = mutations();

        saved.updateThreadOrder.mockRejectedValueOnce(new Error("offline"));

        await expect(applyDragEnd({ id: "t3" }, { id: "t1" }, groups, saved)).rejects.toThrow("offline");
    });

    describe("collections", () => {
        const collection = (title: string, threadIds: string[], id: string): ThreadGroup =>
            ({ ...group(title, threadIds), collection: { archivedCount: 0, color: "blue", id }, groupType: "threadCollection" }) as ThreadGroup;
        const withCollections: ThreadGroup[] = [collection("Release", ["m1", "m2"], "c1"), collection("Empty", [], "c2"), ...groups];

        it("files a chat from a project or a date section into the collection whose header it is dropped on", async () => {
            const saved = mutations();

            await applyDragEnd({ id: "a1" }, { id: "thread-collection-c1" }, withCollections, saved);
            await applyDragEnd({ id: "t1" }, { id: "thread-collection-c2" }, withCollections, saved);

            expect(saved.setThreadCollection.mock.calls).toStrictEqual([[{ collectionId: "c1", threadId: "a1" }], [{ collectionId: "c2", threadId: "t1" }]]);
            expect(saved.moveThreadToProject).not.toHaveBeenCalled();
            expect(saved.updateThreadOrder).not.toHaveBeenCalled();
        });

        it("files a chat dropped on a member of a collection, without changing its project", async () => {
            const saved = mutations();

            await applyDragEnd({ id: "a1" }, { id: "m1" }, withCollections, saved);

            expect(saved.setThreadCollection).toHaveBeenCalledWith({ collectionId: "c1", threadId: "a1" });
            expect(saved.moveThreadToProject).not.toHaveBeenCalled();
        });

        it("moves a chat from one collection to another, and leaves one dropped on its own collection alone", async () => {
            const saved = mutations();

            await applyDragEnd({ id: "m1" }, { id: "thread-collection-c2" }, withCollections, saved);
            await applyDragEnd({ id: "m1" }, { id: "thread-collection-c1" }, withCollections, saved);
            await applyDragEnd({ id: "m1" }, { id: "m2" }, withCollections, saved);

            expect(saved.setThreadCollection.mock.calls).toStrictEqual([[{ collectionId: "c2", threadId: "m1" }]]);
            expect(saved.updateThreadOrder).not.toHaveBeenCalled();
        });

        it("takes a member out onto a project or a date section by clearing its collection only, never its project", async () => {
            const saved = mutations();

            await applyDragEnd({ id: "m1" }, { id: "project-pB" }, withCollections, saved);
            await applyDragEnd({ id: "m1" }, { id: "b1" }, withCollections, saved);
            await applyDragEnd({ id: "m2" }, { id: "t2" }, withCollections, saved);

            expect(saved.setThreadCollection.mock.calls).toStrictEqual([
                [{ collectionId: null, threadId: "m1" }],
                [{ collectionId: null, threadId: "m1" }],
                [{ collectionId: null, threadId: "m2" }],
            ]);
            expect(saved.moveThreadToProject).not.toHaveBeenCalled();
            expect(saved.updateThreadOrder).not.toHaveBeenCalled();
        });

        it("leaves a member alone when it is dropped nowhere the list knows", async () => {
            const saved = mutations();

            await applyDragEnd({ id: "m1" }, { id: "missing" }, withCollections, saved);

            expect(saved.setThreadCollection).not.toHaveBeenCalled();
        });

        it("rejects when filing fails, so the list can report it", async () => {
            const saved = mutations();

            saved.setThreadCollection.mockRejectedValueOnce(new Error("offline"));

            await expect(applyDragEnd({ id: "t1" }, { id: "thread-collection-c1" }, withCollections, saved)).rejects.toThrow("offline");
        });
    });
});
