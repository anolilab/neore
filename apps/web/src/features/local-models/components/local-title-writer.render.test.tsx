// @vitest-environment jsdom

/** When the open chat's title is asked for: with the setting only, once when it opens and once after each reply. */
import { render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

import LocalTitleWriter from "./local-title-writer";

const state = vi.hoisted(() => {
    return { messages: [] as unknown[], model: undefined as string | undefined, write: vi.fn(async () => "saved") };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { backgroundModel: state.model } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatMessages: () => {
            return { messages: state.messages };
        },
    };
});
vi.mock("../hooks/use-local-title", () => {
    return { default: () => state.write };
});

const reply = (id: string, status = "success") => {
    return { id, role: "assistant", status, text: "" };
};

beforeEach(() => {
    state.write.mockClear();
    state.messages = [reply("r1")];
    state.model = "custom:home/small";
});

it("asks nothing for someone who chose no local model", () => {
    state.model = "";
    render(<LocalTitleWriter threadId="t1" />);

    expect(state.write).not.toHaveBeenCalled();
});

it("asks once for each settled reply, not while one is written", () => {
    const { rerender } = render(<LocalTitleWriter threadId="t1" />);

    rerender(<LocalTitleWriter threadId="t1" />);
    expect(state.write).toHaveBeenCalledTimes(1);

    state.messages = [reply("r1"), reply("r2", "streaming")];
    rerender(<LocalTitleWriter threadId="t1" />);
    expect(state.write).toHaveBeenCalledTimes(1);

    state.messages = [reply("r1"), reply("r2")];
    rerender(<LocalTitleWriter threadId="t1" />);
    expect(state.write).toHaveBeenCalledTimes(2);

    state.messages = [reply("other")];
    rerender(<LocalTitleWriter threadId="t2" />);
    expect(state.write).toHaveBeenLastCalledWith("t2");
});

it("does not ask again for the same reply when the model could not be reached", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    state.write.mockRejectedValueOnce(new Error("off"));

    const { rerender } = render(<LocalTitleWriter threadId="t1" />);

    await Promise.resolve();
    rerender(<LocalTitleWriter threadId="t1" />);
    expect(state.write).toHaveBeenCalledTimes(1);
});
