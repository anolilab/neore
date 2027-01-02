// @vitest-environment jsdom

/** The running reply and the side panel read a run's body as one query, the proof of an unlocked chat in both. */
import { rememberUnlockProof } from "@neore/client-runtime";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import HelperAgentsRow from "@/features/chat/sidebar/helper-agents-row";
import { StreamingPlaceholder } from "@/features/chat/thread/streaming-placeholder";

vi.mock("@lingui/core/macro", () => {
    return { plural: String };
});
vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray) => String.raw({ raw: strings }) };
        },
    };
});
vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");
    const leaf = {
        queryOptions: (args: unknown) => {
            return { queryFn: args === skipToken ? skipToken : async () => null, queryKey: ["stream-body", args === skipToken ? "none" : args] };
        },
    };
    // Any depth of namespace (`crpc.a.b.fn`) ends at `leaf`.
    const namespace: object = new Proxy({}, { get: (_target, key) => (Object.hasOwn(leaf, key) ? leaf[key as keyof typeof leaf] : namespace) });

    return { useCRPC: () => namespace };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatMessages: () => {
            return { messages: [] };
        },
    };
});
vi.mock("@/features/chat/group/speaker-label", () => {
    return { SpeakerChip: () => null };
});
vi.mock("@/features/chat/thread/message-content", () => {
    return { default: () => null };
});

describe("the running body's query", () => {
    it("is one for the reply and the panel, also in a chat that was unlocked", async () => {
        rememberUnlockProof("t1", "proof-1", Date.now() + 60_000);

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

        render(
            <QueryClientProvider client={client}>
                <StreamingPlaceholder streamId="s1" threadId="t1" />
                <HelperAgentsRow liveStreamId="s1" reportsHelpers threadId="t1" />
            </QueryClientProvider>,
        );

        await waitFor(() => expect(client.isFetching()).toBe(0));

        expect(
            client
                .getQueryCache()
                .findAll({ queryKey: ["stream-body"] })
                .map((query) => query.queryKey[1])
                .filter((args) => args !== "none"),
        ).toEqual([{ streamId: "s1", unlockProof: "proof-1" }]);
    });
});
