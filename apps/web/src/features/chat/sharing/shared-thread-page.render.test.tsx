// @vitest-environment jsdom

/**
 * Which "Make my own copy" the read-only page offers: a live public chat copies by its link's token, a snapshot by its own, through its
 * own button, so a snapshot's token is never handed to the live-chat copy (which would also build a `/thread/…` sign-in address, not a
 * bearer one).
 */
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@neore/chat-ui/chat/message-item", () => {
    return { default: () => <div>message</div> };
});
vi.mock("@tanstack/react-router", () => {
    return { Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a> };
});
vi.mock("@/features/marketing/landing-chat/header-parts", () => {
    return { HomeLink: () => <a href="/">Neore</a> };
});
vi.mock("@/lib/env", () => {
    return { default: { VITE_APP_TITLE: "Neore Chat", VITE_LUNORA_URL: "https://backend.example" } };
});
vi.mock("@/features/chat/group/speaker-label", () => {
    return { SpeakerChip: () => null };
});
vi.mock("./copy-shared-chat-button", () => {
    return {
        CopyPublicChatButton: ({ token }: { token: string }) => <button type="button">public copy {token}</button>,
        CopySnapshotButton: ({ ownThreadId, token }: { ownThreadId?: string; token: string }) => (
            <button type="button">
                snapshot copy {token}
                {ownThreadId && ` of ${ownThreadId}`}
            </button>
        ),
    };
});

const { default: SharedThreadPage } = await import("./shared-thread-page");

const thread = { createdAt: 1_700_000_000_000, messages: [], title: "Plan" };

describe("SharedThreadPage copy button", () => {
    it("offers the snapshot's own copy on a snapshot, named by the snapshot's token", () => {
        render(<SharedThreadPage snapshot={{ expiresAt: 1_800_000_000_000, token: "snap-token" }} status="ok" thread={thread as never} />);

        expect(screen.getByRole("button", { name: "snapshot copy snap-token" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "public copy snap-token" })).toBeNull();
    });

    it("hands the owner's chat id from the snapshot read to the snapshot's button", () => {
        render(
            <SharedThreadPage snapshot={{ expiresAt: 1_800_000_000_000, ownThreadId: "own-1", token: "snap-token" }} status="ok" thread={thread as never} />,
        );

        expect(screen.getByRole("button", { name: "snapshot copy snap-token of own-1" })).toBeTruthy();
    });

    it("never offers the live-chat copy a snapshot's token, whatever else the page is given", () => {
        render(<SharedThreadPage snapshot={{ expiresAt: 1_800_000_000_000 }} status="ok" thread={thread as never} token="live-token" />);

        expect(screen.queryByRole("button")).toBeNull();
    });

    it("offers the live-chat copy on a public chat, and none when it names no link", () => {
        const view = render(<SharedThreadPage status="ok" thread={thread as never} token="live-token" />);

        expect(screen.getByRole("button", { name: "public copy live-token" })).toBeTruthy();
        view.unmount();

        render(<SharedThreadPage status="ok" thread={thread as never} />);
        expect(screen.queryByRole("button")).toBeNull();
    });
});
