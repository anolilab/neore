/** A command's report is not something to forward: a forward quotes a prompt as the person's own words. */

import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import InMenu from "@/features/chat/thread/in-menu-test-kit";
import type { UIMessage } from "@/lib/agent";

import { useForwardSelectionStore } from "./forward-selection-store";
import MessageSelectCheckbox from "./message-select-checkbox";
import SelectMessagesItem from "./select-messages-item";

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray) => strings.join("");

    return {
        useLingui: () => {
            return { t };
        },
    };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { threadId: "thread-1" };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-validated-thread", () => {
    return { isValidThreadId: () => true };
});

const row = (id: string, marks?: { commandOutput: boolean }): UIMessage =>
    ({ id, parts: [{ text: id, type: "text", ...(marks && { providerMetadata: { neore: marks } }) }], role: "user", text: id }) as unknown as UIMessage;

const report = row("report", { commandOutput: true });

describe("forwarding a command's report", () => {
    afterEach(() => {
        useForwardSelectionStore.getState().clear();
    });

    it("offers no way into select mode from it", () => {
        render(
            <InMenu>
                <SelectMessagesItem message={report} />
            </InMenu>,
        );

        expect(screen.queryByRole("menuitem")).toBeNull();
    });

    it("gives it no checkbox in select mode", () => {
        useForwardSelectionStore.getState().start("thread-1");
        render(
            <>
                <MessageSelectCheckbox message={row("typed")} />
                <MessageSelectCheckbox message={report} />
            </>,
        );

        expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    });
});
