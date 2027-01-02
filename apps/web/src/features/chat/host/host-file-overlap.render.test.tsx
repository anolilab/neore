// @vitest-environment jsdom

import { act, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import HostFileOverlap from "./host-file-overlap";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, params }: { children: ReactNode; params: { threadId: string } }) => <a href={`/chat/${params.threadId}`}>{children}</a>,
    };
});
vi.mock("@/features/chat/split/use-open-chat-link-props", () => {
    return {
        useOpenChatLinkProps: () => () => {
            return { onAuxClick: vi.fn(), onClick: vi.fn() };
        },
    };
});

const soon = (): number => Date.now() + 60_000;

describe(HostFileOverlap, () => {
    it("links the other chat and names five files, counting the rest", () => {
        const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"];

        render(<HostFileOverlap overlaps={[{ files, threadId: "t2", title: "Fix the login", until: soon() }]} threadId="t1" />);

        expect(screen.getByRole("link", { name: "Fix the login" }).getAttribute("href")).toBe("/chat/t2");
        expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([...files.slice(0, 5), "and 2 more"]);
    });

    it("does not name a locked chat, and writes a hidden character of a path as its code", () => {
        render(<HostFileOverlap overlaps={[{ files: ["a\u{202E}.ts"], isLocked: true, threadId: "t2", until: soon() }]} threadId="t1" />);

        expect(screen.getByRole("link", { name: "Locked chat" })).toBeTruthy();
        expect(screen.getByRole("listitem").textContent).toBe("a⟨U+202E⟩.ts");
    });

    it("says nothing without a warning, and stops saying one once its time is over", () => {
        const { unmount } = render(<HostFileOverlap overlaps={undefined} threadId="t1" />);

        expect(screen.getByRole("status").textContent).toBe("");

        unmount();
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        render(<HostFileOverlap overlaps={[{ files: ["a.ts"], threadId: "t2", until: soon() }]} threadId="t1" />);

        expect(screen.getByRole("listitem").textContent).toBe("a.ts");

        act(() => {
            vi.advanceTimersByTime(2 * 60_000);
        });

        expect(screen.getByRole("status").textContent).toBe("");
    });
});
