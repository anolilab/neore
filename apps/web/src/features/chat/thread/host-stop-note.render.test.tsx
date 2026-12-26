/** Why a coding agent's prompt has no whole answer, told in the thread: once, in our words, beside whatever the agent did write. */
import MessageContent from "@neore/chat-ui/chat/message-content";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import HostStopNote from "./host-stop-note";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const REFUSED = "The agent declined to go on with this message.";

describe("a coding agent's reply with a stop reason", () => {
    it("says the reason once, not again as the error it was saved with", () => {
        render(
            <>
                <MessageContent message={{ error: REFUSED, hostStop: "refusal", id: "m1", parts: [], role: "assistant", status: "failed" }} />
                <HostStopNote stop="refusal" />
            </>,
        );

        expect(screen.getAllByText(REFUSED)).toHaveLength(1);
    });
});
