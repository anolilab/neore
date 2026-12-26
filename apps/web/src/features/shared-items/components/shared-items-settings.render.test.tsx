/** `<SharedItemsSettings>`: what each row says, ending one after a question, a refusal that keeps the row, and focus once a row is gone. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SharedItem } from "../lib/shared-item";
import SharedItemsSettings from "./shared-items-settings";

const calls = vi.hoisted(() => {
    return { mutation: vi.fn(), query: vi.fn(), toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { message: String.raw({ raw: strings }, ...values) };
        },
        plural: (count: number, words: { one: string; other: string }) => (count === 1 ? words.one : words.other).replace("#", () => String(count)),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { message: string }) => descriptor.message, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, params, to }: { children: ReactNode; params?: Record<string, string>; to: string }) => (
            <a href={to.replaceAll(/\$(\w+)/gu, (_, key: string) => params?.[key] ?? "")}>{children}</a>
        ),
    };
});

vi.mock("sonner", () => {
    return { toast: calls.toast };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-alice" } } };
        },
    };
});

vi.mock("@/features/layout/hooks/use-ui-state", () => {
    return {
        useModalState: () => {
            return { close: () => {} };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { chat: { snapshots: { listSnapshots: { queryKey: () => ["snapshots"] } } } };
        },
        useLunora: () => {
            return { mutation: calls.mutation, query: calls.query };
        },
    };
});

const PUBLIC: SharedItem = { audience: "anyone", itemId: "t1", kind: "chat_public", shareId: "t1", title: "Plans" };
const PERSON: SharedItem = {
    itemId: "t1",
    kind: "chat_person",
    permission: "write",
    person: { email: "bob@example.com", id: "u-bob", name: "Bob" },
    shareId: "u-bob",
    title: "Plans",
};
const NAMELESS: SharedItem = {
    itemId: "p1",
    kind: "page_person",
    permission: "read",
    person: { email: "eve@example.com", id: "u-eve", name: "" },
    shareId: "u-eve",
};
const ORG: SharedItem = { itemId: "t2", kind: "chat_organization", organizationId: "o1", shareId: "t2", title: "Budget" };

const LEFT: SharedItem = { audience: "organization", itemId: "c1", kind: "knowledge_collection", organizationId: "o2", shareId: "c1", title: "Notes" };

const NOTHING_SHARED = /Nothing of yours is shared/u;

const serve = (...items: SharedItem[]) => {
    calls.query.mockResolvedValue({ continueCursor: null, organizations: [{ id: "o1", name: "Acme" }], page: items });
};

const show = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <SharedItemsSettings />
        </QueryClientProvider>,
    );

/** Asks to end a share and confirms it. */
const end = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(await screen.findByRole("button", { name }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Stop sharing" }));
};

beforeEach(() => {
    vi.clearAllMocks();
    calls.mutation.mockResolvedValue(null);
});

describe("what a person shares", () => {
    it("is listed under who can reach it, with the item's own page and the person's name, or their address without one", async () => {
        serve(PERSON, NAMELESS, PUBLIC, ORG, LEFT);
        show();

        expect(await screen.findByText("5 things shared")).toBeTruthy();
        expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual([
            "Anyone with the link, or everyone",
            "Everyone in an organization",
            "People you gave access",
        ]);
        expect(screen.getByText("Bob · bob@example.com · Read & Write")).toBeTruthy();
        expect(screen.getByText("eve@example.com · Read Only")).toBeTruthy();
        expect(screen.getByText("Acme")).toBeTruthy();
        expect(screen.getByText("An organization you left")).toBeTruthy();
        expect(screen.getByRole("link", { name: "Untitled" }).getAttribute("href")).toBe("/pages/p1");
        expect(screen.getByRole("link", { name: "Budget" }).getAttribute("href")).toBe("/chat/t2");
    });

    it("says that nothing is shared only when a read said so, not when it failed", async () => {
        calls.query.mockRejectedValue(new Error("offline"));
        show();

        expect(await screen.findByText("Could not load what you share.")).toBeTruthy();
        expect(screen.queryByText(NOTHING_SHARED)).toBeNull();

        serve();
        await userEvent.setup().click(screen.getByRole("button", { name: "Try Again" }));

        expect(await screen.findByText(NOTHING_SHARED)).toBeTruthy();
    });

    it("ends one share after asking, names what it ends, and hands the focus to the next one", async () => {
        const user = userEvent.setup();

        serve(PUBLIC, PERSON);
        show();
        await user.click(await screen.findByRole("button", { name: "Stop sharing Plans (Chat: public link)" }));

        const dialog = await screen.findByRole("alertdialog");

        expect(dialog.textContent).toContain("The link stops working for everyone.");
        await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
        expect(calls.mutation).not.toHaveBeenCalled();

        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        serve(PERSON);
        await end(user, "Stop sharing Plans (Chat: public link)");

        await waitFor(() => expect(screen.queryByRole("button", { name: "Stop sharing Plans (Chat: public link)" })).toBeNull());
        expect(calls.mutation).toHaveBeenCalledTimes(1);
        expect(calls.mutation.mock.lastCall?.[1]).toStrictEqual({ isPublic: false, threadId: "t1" });
        await waitFor(() => expect(screen.getByRole("button", { name: "Stop sharing Plans with Bob" }).matches(":focus")).toBe(true));
    });

    it("shows a chat again that was shared again after its link was ended here", async () => {
        const user = userEvent.setup();

        // The read after the end still holds it: someone published it again.
        serve(PUBLIC);
        show();
        await end(user, "Stop sharing Plans (Chat: public link)");

        await waitFor(() => expect(calls.toast.success).toHaveBeenCalled());
        expect(await screen.findByRole("button", { name: "Stop sharing Plans (Chat: public link)" })).toBeTruthy();
    });

    it.each([
        [{ data: { code: "GUEST_NOTES_WAITING" } }, "error", "A guest left messages"],
        [{ code: "NOT_FOUND" }, "info", "This was no longer shared."],
        [{ code: "CONFLICT" }, "error", "It is still shared"],
        [{ code: "FORBIDDEN" }, "error", "You cannot end this one from here"],
        [{ code: "CONFLICT", data: { code: "INVITE_USED" } }, "info", "Someone already used this invite"],
    ] as const)("keeps the row and says why when it was refused: %j", async (error, level, words) => {
        serve(PUBLIC);
        calls.mutation.mockRejectedValue(Object.assign(new Error("refused"), error));
        show();
        await end(userEvent.setup(), "Stop sharing Plans (Chat: public link)");

        await waitFor(() => expect(calls.toast[level]).toHaveBeenCalledWith(expect.stringContaining(words)));
        expect(calls.toast.success).not.toHaveBeenCalled();
        expect(await screen.findByRole("button", { name: "Stop sharing Plans (Chat: public link)" })).toBeTruthy();
    });
});
