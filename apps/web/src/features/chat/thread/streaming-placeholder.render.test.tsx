/**
 * Render-count harness for the streaming reply: how often the markdown renderer
 * (`MessageContent`) re-renders while chunks arrive, and while none do.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { createElement, memo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UIMessage } from "@/lib/agent";

const harness = vi.hoisted(() => {
    return {
        contentPaints: 0,
        /** What the persisted body read (`getStreamBody`) answers; null reads as "no body yet". */
        body: null as unknown,
        /** Ends the stream the test is feeding. */
        finish: undefined as (() => void) | undefined,
        lastText: "",
        /** Sends one NDJSON line on the stream the test is feeding. */
        push: undefined as ((line: string) => void) | undefined,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");
    const leaf = {
        queryOptions: (args: unknown) => {
            return { queryFn: args === skipToken ? skipToken : async () => harness.body, queryKey: ["stream-body", args] };
        },
    };
    // Any depth of namespace (`crpc.a.b.fn`) ends at `leaf`.
    const namespace: object = new Proxy({}, { get: (_target, key) => (Object.hasOwn(leaf, key) ? leaf[key as keyof typeof leaf] : namespace) });

    return { useCRPC: () => namespace };
});

vi.mock("@/features/chat/group/speaker-label", () => {
    return { SpeakerChip: () => null };
});

vi.mock("./message-content", () => {
    return {
        // Memoized like the real one (`message-content.tsx`), which a parent re-render for something else must not repaint.
        default: memo(({ message }: { message: UIMessage }) => {
            harness.contentPaints += 1;
            harness.lastText = message.text;

            return createElement("div", { "data-testid": "content" }, message.text);
        }),
    };
});

const { StreamingPlaceholder } = await import("./streaming-placeholder");

const CHUNKS = 50;

const encoder = new TextEncoder();

const wait = (ms: number) =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

const mount = (onText?: (streamId: string, text: string) => void) => {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            harness.push = (line) => controller.enqueue(encoder.encode(`${line}\n`));
            harness.finish = () => {
                try {
                    controller.close();
                } catch {
                    // Already closed by the test.
                }
            };
        },
    });

    vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(body, { status: 200 })),
    );

    render(
        <QueryClientProvider client={new QueryClient()}>
            <StreamingPlaceholder gatewayUrl="https://gateway.test" onText={onText} streamId="stream-1" streamToken="token" />
        </QueryClientProvider>,
    );
};

describe("streaming placeholder render cost", () => {
    // `act()` batches every update inside it into one commit, which would hide
    // exactly the per-chunk renders this measures. Let React schedule for real.
    beforeEach(() => {
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
        harness.contentPaints = 0;
        harness.lastText = "";
        harness.body = null;
    });

    afterEach(() => {
        harness.finish?.();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("renders the markdown once per frame for a burst of chunks, and shows all of them", async () => {
        // Frames run only when the test says so, which makes the count exact.
        const frames: FrameRequestCallback[] = [];

        vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
            frames.push(callback);

            return frames.length;
        });
        vi.stubGlobal("cancelAnimationFrame", () => {});

        mount();
        // The stream is being read; the paints before the first chunk are not the burst's.
        await vi.waitFor(() => expect(fetch).toHaveBeenCalled());

        const baseline = harness.contentPaints;

        // One network read per chunk, all of them before the next frame.
        for (let index = 0; index < CHUNKS; index += 1) {
            harness.push?.(JSON.stringify({ text: `t${index} ` }));
            await wait(0);
        }

        const due = [...frames];

        frames.length = 0;

        for (const frame of due) {
            frame(performance.now());
        }

        const everything = Array.from({ length: CHUNKS }, (_, index) => `t${index} `).join("");

        await vi.waitFor(() => expect(harness.lastText).toBe(everything));

        // Before frame batching: one render per chunk, so 50 here.
        expect(harness.contentPaints - baseline).toBe(1);
    });

    it("does not re-render the markdown while no chunk arrives", async () => {
        // Only the metrics bar's interval is faked, so the stream and React keep their real clocks.
        vi.useFakeTimers({ toFake: ["clearInterval", "setInterval"] });
        mount();

        harness.push?.(JSON.stringify({ text: "hello" }));
        // Polled, not a fixed sleep: a slow runner (Windows CI) had not painted the chunk after 50ms.
        await vi.waitFor(() => expect(harness.lastText).toBe("hello"));

        const baseline = harness.contentPaints;

        // The metrics bar ticks every 100ms; the reply itself did not change.
        await vi.advanceTimersByTimeAsync(550);

        // Before the metrics bar was split out: one render per tick (5 here).
        expect(harness.contentPaints - baseline).toBe(0);
        expect(screen.getByTestId("content").textContent).toBe("hello");
    });

    it("starts over at a group-chat speaker change inside one frame", async () => {
        mount();

        harness.push?.(JSON.stringify({ speaker: { name: "Ada", skillId: "ada" }, text: "a" }));
        harness.push?.(JSON.stringify({ text: "b" }));
        harness.push?.(JSON.stringify({ speaker: { name: "Bo", skillId: "bo" }, text: "c" }));
        harness.push?.(JSON.stringify({ text: "d" }));

        // Without the reset this settles on "abcd", never passing through "cd".
        await vi.waitFor(() => expect(harness.lastText).toBe("cd"));
    });

    it("keeps the streamed text inside .message-text and the metrics bar outside it", async () => {
        mount();

        harness.push?.(JSON.stringify({ text: "hello" }));
        await vi.waitFor(() => expect(harness.lastText).toBe("hello"));

        // eslint-disable-next-line testing-library/no-node-access -- the assertion is about DOM ancestry
        expect(screen.getByTestId("content").closest(".message-text")).not.toBeNull();
        // The metrics bar's idle row; the count first proves it rendered, so the next check is not vacuous.
        // eslint-disable-next-line testing-library/no-node-access -- the assertion is about DOM ancestry
        expect(document.querySelectorAll(".text-xs").length).toBeGreaterThan(0);
        // eslint-disable-next-line testing-library/no-node-access -- the assertion is about DOM ancestry
        expect(document.querySelectorAll(".message-text .text-xs")).toHaveLength(0);
    });

    it("shows a running tool call's progress without touching the reply, and drops it when the call ends", async () => {
        mount();

        harness.push?.(JSON.stringify({ text: "Looking." }));
        await vi.waitFor(() => expect(harness.lastText).toBe("Looking."));

        const baseline = harness.contentPaints;
        const tool = { serverName: "Docs", toolCallId: "call_1", toolName: "index" };

        harness.push?.(JSON.stringify({ text: "", toolProgress: { ...tool, message: "Page 1", progress: 1, total: 4 } }));
        await vi.waitFor(() => expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25"));

        harness.push?.(JSON.stringify({ text: "", toolProgress: { ...tool, message: "Page 2", progress: 2, total: 4 } }));
        await vi.waitFor(() => expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50"));

        expect(screen.getByText("Page 2", { selector: "p" })).toBeDefined();
        expect(screen.getAllByRole("progressbar")).toHaveLength(1);
        expect(harness.contentPaints - baseline).toBe(0);

        harness.push?.(JSON.stringify({ text: "", toolProgress: { ...tool, ended: true } }));
        await vi.waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());

        expect(harness.lastText).toBe("Looking.");
    });

    it("keeps showing a running call's progress from the persisted body when there is no live stream", async () => {
        harness.body = {
            reasoning: "",
            status: "streaming",
            text: "Looking.",
            toolProgress: [{ message: "Page 3", progress: 3, serverName: "Docs", toolCallId: "call_1", toolName: "index", total: 4 }],
        };

        render(
            <QueryClientProvider client={new QueryClient()}>
                <StreamingPlaceholder streamId="stream-1" />
            </QueryClientProvider>,
        );

        await vi.waitFor(() => expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("75"));

        expect(screen.getByText("Page 3", { selector: "p" })).toBeDefined();
    });

    it("shows the final text when the stream ends", async () => {
        mount();

        harness.push?.(JSON.stringify({ reasoning: "think", text: "a" }));
        harness.push?.(JSON.stringify({ text: "b" }));
        harness.finish?.();

        await vi.waitFor(() => expect(harness.lastText).toBe("ab"));
    });

    it("tells the announcer the answer text as it grows, without the reasoning", async () => {
        const onText = vi.fn<(streamId: string, text: string) => void>();

        mount(onText);
        harness.push?.(JSON.stringify({ reasoning: "think", text: "a" }));
        harness.push?.(JSON.stringify({ text: "b" }));
        harness.finish?.();

        await vi.waitFor(() => expect(onText).toHaveBeenLastCalledWith("stream-1", "ab"));
    });
});
