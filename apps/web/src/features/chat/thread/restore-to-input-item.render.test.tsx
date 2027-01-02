// @vitest-environment jsdom

/**
 * "Restore to input" puts a message's text in the composer, from where it goes out as the owner's own words: a guest's note
 * the owner sent on must not offer it; text the owner did not type (a link's draft, an admin's message) keeps its mark.
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { UIMessage } from "@/lib/agent";

import InMenu from "./in-menu-test-kit";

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

vi.mock("@/features/chat/core/utils/composer-restore", () => {
    return {
        extractComposerRestorePayload: () => {
            return { files: [], text: "please call me back" };
        },
        requestComposerRestore: vi.fn(),
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "owner-1" } } };
        },
    };
});

const { default: RestoreToInputItem } = await import("./restore-to-input-item");
const { requestComposerRestore } = await import("@/features/chat/core/utils/composer-restore");

// A saved row names its sender; `null` leaves the name off, as on a row nobody can be shown to have sent.
const userMessage = (part: { providerMetadata?: { neore: Record<string, unknown> } }, userId: string | null = "owner-1"): UIMessage =>
    ({
        ...(userId !== null && { userId }),
        id: "m1",
        key: "m1",
        order: 1,
        parts: [{ text: "please call me back", type: "text", ...part }],
        role: "user",
        status: "success",
        text: "please call me back",
    }) as unknown as UIMessage;

describe("RestoreToInputItem", () => {
    it("offers the owner's own message back to the composer", () => {
        render(
            <InMenu>
                <RestoreToInputItem message={userMessage({})} />
            </InMenu>,
        );

        expect(screen.getByRole("menuitem", { name: "Restore to input" })).toBeTruthy();
    });

    it("offers nothing for a command's report", () => {
        render(
            <InMenu>
                <RestoreToInputItem message={userMessage({ providerMetadata: { neore: { commandOutput: true } } })} />
            </InMenu>,
        );

        expect(screen.queryByRole("menuitem", { name: "Restore to input" })).toBeNull();
    });

    it("offers nothing for a guest's note the owner sent on", () => {
        render(
            <InMenu>
                <RestoreToInputItem message={userMessage({ providerMetadata: { neore: { guestText: "note-1" } } })} />
            </InMenu>,
        );

        expect(screen.queryByRole("menuitem", { name: "Restore to input" })).toBeNull();
    });

    it("sends a message an admin wrote while acting as the owner back marked, so the owner's send of it is not their own", async () => {
        render(
            <InMenu>
                <RestoreToInputItem message={userMessage({ providerMetadata: { neore: { notTyped: { impersonated: true } } } })} />
            </InMenu>,
        );
        await userEvent.click(screen.getByRole("menuitem", { name: "Restore to input" }));

        expect(requestComposerRestore).toHaveBeenLastCalledWith({ draftFrom: "impersonated", files: [], text: "please call me back" });
    });

    it("sends a link's draft back to the composer with its mark, so its next send is marked", async () => {
        render(
            <InMenu>
                <RestoreToInputItem message={userMessage({ providerMetadata: { neore: { notTyped: { draft: "promptLink" } } } })} />
            </InMenu>,
        );
        await userEvent.click(screen.getByRole("menuitem", { name: "Restore to input" }));

        expect(requestComposerRestore).toHaveBeenLastCalledWith({ draftFrom: "promptLink", files: [], text: "please call me back" });
    });

    it("sends a collaborator's message in a shared chat back marked, so the viewer's send of it is not their own", async () => {
        render(
            <InMenu>
                <RestoreToInputItem message={userMessage({}, "collaborator-1")} />
            </InMenu>,
        );
        await userEvent.click(screen.getByRole("menuitem", { name: "Restore to input" }));

        expect(requestComposerRestore).toHaveBeenLastCalledWith({ draftFrom: "collaborator", files: [], text: "please call me back" });
    });

    it("keeps a stronger mark on a collaborator's message an admin wrote", async () => {
        render(
            <InMenu>
                <RestoreToInputItem message={userMessage({ providerMetadata: { neore: { notTyped: { impersonated: true } } } }, "collaborator-1")} />
            </InMenu>,
        );
        await userEvent.click(screen.getByRole("menuitem", { name: "Restore to input" }));

        expect(requestComposerRestore).toHaveBeenLastCalledWith({ draftFrom: "impersonated", files: [], text: "please call me back" });
    });

    it("sends the viewer's own saved message back unmarked", async () => {
        render(
            <InMenu>
                <RestoreToInputItem message={userMessage({}, "owner-1")} />
            </InMenu>,
        );
        await userEvent.click(screen.getByRole("menuitem", { name: "Restore to input" }));

        expect(requestComposerRestore).toHaveBeenLastCalledWith({ files: [], text: "please call me back" });
    });

    it("sends a saved message naming no sender back marked: the viewer cannot be shown to have sent it", async () => {
        render(
            <InMenu>
                <RestoreToInputItem message={userMessage({}, null)} />
            </InMenu>,
        );
        await userEvent.click(screen.getByRole("menuitem", { name: "Restore to input" }));

        expect(requestComposerRestore).toHaveBeenLastCalledWith({ draftFrom: "collaborator", files: [], text: "please call me back" });
    });
});
