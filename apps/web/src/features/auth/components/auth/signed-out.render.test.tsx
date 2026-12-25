/** `<SignedOut>` says that drafts are gone only when the session is known to be over. */
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import SignedOut from "./signed-out";

const session = vi.hoisted(() => {
    return { current: { isAnonymous: false, isSessionUnknown: false, user: undefined as { id: string } | undefined } };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
        Navigate: ({ to }: { to: string }) => <p>{`to ${to}`}</p>,
    };
});

vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return { default: () => session.current };
});

const DRAFTS_RE = /unsent drafts are gone/u;

describe("the page after signing out", () => {
    beforeEach(() => {
        session.current = { isAnonymous: false, isSessionUnknown: false, user: undefined };
    });

    it("says what happened to drafts and chats", () => {
        render(<SignedOut />);

        expect(screen.getByRole("heading", { name: "Signed out" })).toBeTruthy();
        expect(screen.getByText(DRAFTS_RE)).toBeTruthy();
    });

    it("claims nothing when the session could not be read", () => {
        session.current.isSessionUnknown = true;

        render(<SignedOut />);

        expect(screen.queryByText(DRAFTS_RE)).toBeNull();
        expect(screen.getByRole("link", { name: "Sign in again" })).toBeTruthy();
    });

    it("sends someone who is signed in to the chat", () => {
        session.current.user = { id: "ada" };

        render(<SignedOut />);

        expect(screen.getByText("to /chat")).toBeTruthy();
    });
});
