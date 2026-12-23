// @vitest-environment jsdom

import { act, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StreamedReplyHandle } from "./streamed-reply-announcement";
import StreamedReplyAnnouncement, { BACKLOG_LENGTH } from "./streamed-reply-announcement";
import { useStreamedReplyStore } from "./streamed-reply-store";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const mount = () => {
    const ref = createRef<StreamedReplyHandle>();
    const view = render(<StreamedReplyAnnouncement active ref={ref} threadId="thread-1" />);
    const push = (text: string, streamId = "stream-1") => {
        act(() => {
            ref.current?.push(streamId, text);
        });
    };
    const finish = (finalText?: string) => {
        view.rerender(<StreamedReplyAnnouncement active={false} finalText={finalText} ref={ref} threadId="thread-1" />);
    };

    return { finish, push };
};

const said = (): string[] => screen.queryAllByRole("paragraph").map((piece) => piece.textContent ?? "");

describe("streamed reply announcement", () => {
    beforeEach(() => {
        useStreamedReplyStore.setState({ readOut: {} });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("is an empty polite log until a sentence is complete", () => {
        const { push } = mount();

        expect(screen.getByRole("log").getAttribute("aria-live")).toBe("polite");
        push("The");
        push("The answer");

        expect(said()).toStrictEqual([]);
    });

    it("adds each complete sentence once, and marks the reply as read out", () => {
        const { push } = mount();

        push("");
        push("First one. Sec");
        push("First one. Second one. Th");

        expect(said()).toStrictEqual(["First one.", "Second one."]);
        expect(useStreamedReplyStore.getState().readOut["thread-1"]).toBe(true);
    });

    it("forgets that the last reply was read out when another starts", () => {
        useStreamedReplyStore.setState({ readOut: { "thread-1": true } });
        mount();

        expect(useStreamedReplyStore.getState().readOut["thread-1"]).toBe(false);
    });

    it("says the tail when the reply ends, from the saved text when it continues the stream", () => {
        const { finish, push } = mount();

        push("First one. The la");
        finish("First one. The last one.");

        expect(said()).toStrictEqual(["First one.", "The last one."]);
    });

    it("clears the pieces a while after the reply ends", () => {
        vi.useFakeTimers();

        const { finish, push } = mount();

        push("Only one.");
        finish();
        expect(said()).toStrictEqual(["Only one."]);

        act(() => {
            vi.advanceTimersByTime(10_000);
        });

        expect(said()).toStrictEqual([]);
    });

    it("does not read the backlog of a reply that was already under way", () => {
        const { push } = mount();
        const backlog = "Old sentence. ".repeat(Math.ceil(BACKLOG_LENGTH / 14) + 1);

        push(backlog);
        push(`${backlog}New sentence. `);

        expect(said()).toStrictEqual(["New sentence."]);
    });

    it("starts over for another stream", () => {
        const { push } = mount();

        push("First reply. ");
        push("Second reply. ", "stream-2");

        expect(said()).toStrictEqual(["Second reply."]);
    });
});
