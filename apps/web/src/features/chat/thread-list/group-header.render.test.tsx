// @vitest-environment jsdom

/** A project group's actions trigger is a three-dot icon; it must carry its own accessible name. */
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/features/chat/collections/collection-header-menu", () => {
    return { default: () => <button type="button">collection menu</button> };
});

const TODAY_NAME = /Today/u;
const RELEASE_EMPTY = /Release, 0/u;
const PROJECT_ACTIONS = /Actions for project/u;
const NEEDS_YOU_NAME = /Needs you/u;

const { default: GroupHeader } = await import("./group-header");

describe("GroupHeader", () => {
    it("names the project actions button", () => {
        render(
            <GroupHeader
                group={{ groupType: "project", projectId: "p1", threads: [], title: "Docs" }}
                groupThreadIds={[]}
                isCollapsed={false}
                isSelectionMode={false}
                onToggleCollapse={() => {}}
                onToggleSelection={() => {}}
                selectedThreadIds={new Set()}
            />,
        );

        expect(screen.getByRole("button", { name: "Actions for project Docs" })).toBeTruthy();
    });

    const baseProps = {
        groupThreadIds: [],
        isCollapsed: false,
        isSelectionMode: false,
        onToggleCollapse: () => {},
        onToggleSelection: () => {},
        selectedThreadIds: new Set<string>(),
    };

    it("shows the thread count as a bare number and keeps the collapse toggle's state", () => {
        const thread = { branchPoint: 0, branchType: "root", children: [], createdAt: 0, depth: 0, status: "idle", threadId: "t1", title: "One" };

        const { rerender } = render(
            <GroupHeader {...baseProps} group={{ groupType: "today", threads: [thread, { ...thread, threadId: "t2" }], title: "Today" }} />,
        );

        // The count is a bare number on screen; a hidden comma keeps the spoken name "Today, 2".
        expect(screen.getByRole("button", { expanded: true, name: TODAY_NAME }).textContent).toBe("Today, 2");
        expect(screen.getByRole("button", { name: "Today, 2" })).toBeTruthy();

        rerender(<GroupHeader {...baseProps} group={{ groupType: "today", threads: [thread], title: "Today" }} isCollapsed />);

        expect(screen.getByRole("button", { expanded: false, name: TODAY_NAME })).toBeTruthy();
    });

    it("shows no 0 for a project whose chats are all listed in the sections above, unlike for an empty one", () => {
        const project = { groupType: "project" as const, projectId: "p1", threads: [], title: "Work" };
        const { rerender } = render(<GroupHeader {...baseProps} group={{ ...project, isEmptiedBySections: true }} />);

        expect(screen.queryByText("0")).toBeNull();

        rerender(<GroupHeader {...baseProps} group={project} />);

        expect(screen.getByText("0")).toBeTruthy();
    });

    it("colours the Needs you group's count with the attention token, and no other group's", () => {
        const { rerender } = render(<GroupHeader {...baseProps} group={{ groupType: "needsYou", isPlaceholder: true, threads: [], title: "Needs you" }} />);

        expect(
            within(screen.getByRole("button", { name: NEEDS_YOU_NAME }))
                .getByText("0")
                .classList.contains("text-attention"),
        ).toBe(true);

        rerender(<GroupHeader {...baseProps} group={{ groupType: "today", threads: [], title: "Today" }} />);

        expect(
            within(screen.getByRole("button", { name: TODAY_NAME }))
                .getByText("0")
                .classList.contains("text-attention"),
        ).toBe(false);
    });

    describe("a collection", () => {
        const thread = { branchPoint: 0, branchType: "root", children: [], createdAt: 0, depth: 0, status: "idle", threadId: "t1", title: "One" };
        const collection = { archivedCount: 0, color: "blue" as const, id: "c1" };
        const sectionFor = (summary: Partial<typeof collection> & { status?: string; waiting?: number }, threads = [thread]) =>
            ({ collection: { ...collection, ...summary }, groupType: "threadCollection", threads, title: "Release" }) as never;

        it("says what is waiting without opening it: the state, the count of chats that need the person, collapsed or not", () => {
            const { rerender } = render(<GroupHeader {...baseProps} group={sectionFor({ status: "needsYou", waiting: 2 })} isCollapsed />);

            expect(screen.getByRole("button", { expanded: false, name: "Release, Needs you, 2 waiting, 1" })).toBeTruthy();
            expect(screen.getByText("2")).toBeTruthy();

            rerender(<GroupHeader {...baseProps} group={sectionFor({ status: "needsYou", waiting: 2 })} />);

            expect(screen.getByRole("button", { expanded: true, name: "Release, Needs you, 2 waiting, 1" })).toBeTruthy();
        });

        it("names the other states for a screen reader", () => {
            const { rerender } = render(<GroupHeader {...baseProps} group={sectionFor({ status: "failed", waiting: 0 })} />);

            expect(screen.getByRole("button", { name: "Release, Failed, 1" })).toBeTruthy();

            rerender(<GroupHeader {...baseProps} group={sectionFor({ status: "working", waiting: 0 })} />);

            expect(screen.getByRole("button", { name: "Release, Working, 1" })).toBeTruthy();

            rerender(<GroupHeader {...baseProps} group={sectionFor({ status: "unread", waiting: 0 })} />);

            expect(screen.getByRole("button", { name: "Release, Unread, 1" })).toBeTruthy();
        });

        it("shows no state for a quiet collection or for the stored copy, which has none to show", () => {
            const { rerender } = render(<GroupHeader {...baseProps} group={sectionFor({ status: "idle", waiting: 0 })} />);

            expect(screen.getByRole("button", { name: "Release, 1" })).toBeTruthy();

            rerender(<GroupHeader {...baseProps} group={sectionFor({})} />);

            expect(screen.getByRole("button", { name: "Release, 1" })).toBeTruthy();
        });

        it("reads 0 · all archived once every member is archived", () => {
            render(<GroupHeader {...baseProps} group={sectionFor({ archivedCount: 3, status: "none", waiting: 0 }, [])} />);

            expect(screen.getByRole("button", { name: RELEASE_EMPTY }).textContent).toContain("all archived");
        });

        it("carries its own actions menu, and a project's menu stays a project's", () => {
            render(<GroupHeader {...baseProps} group={sectionFor({ status: "idle", waiting: 0 })} />);

            expect(screen.getByRole("button", { name: "collection menu" })).toBeTruthy();
            expect(screen.queryByRole("button", { name: PROJECT_ACTIONS })).toBeNull();
        });
    });
});
