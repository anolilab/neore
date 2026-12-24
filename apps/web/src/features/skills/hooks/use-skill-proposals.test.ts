/** After a suggestion is made or decided, every read of the queue is stale: the lists and views with arguments too. */
import { lunoraQueryOptions } from "@lunora/react";
import { api } from "@neore/backend/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { useRefreshSkillProposals } from "./use-skill-proposals";

vi.mock("@/lib/lunora/crpc", async () => {
    const { lunoraQueryOptions: options } = await import("@lunora/react");
    const { api: backend } = await import("@neore/backend/api");
    // The real keys, as the shim builds them: called without arguments it keys the read made with none.
    const leaf = (reference: never) => {
        return { queryKey: (args: unknown = {}) => options({} as never, reference, args as never).queryKey };
    };

    return {
        useCRPC: () => {
            return {
                skills: {
                    proposals: {
                        getSkillProposal: leaf(backend.skills.proposals.getSkillProposal as never),
                        listSkillProposals: leaf(backend.skills.proposals.listSkillProposals as never),
                    },
                },
            };
        },
    };
});

const keyOf = (reference: unknown, args: Record<string, unknown>) => lunoraQueryOptions({} as never, reference as never, args as never).queryKey;

describe(useRefreshSkillProposals, () => {
    it("marks the inbox, a skill's list and a suggestion's view stale", async () => {
        const client = new QueryClient();
        const keys = [
            keyOf(api.skills.proposals.listSkillProposals, {}),
            keyOf(api.skills.proposals.listSkillProposals, { skillId: "skill-1" }),
            keyOf(api.skills.proposals.getSkillProposal, { proposalId: "proposal-1" }),
        ];

        for (const key of keys) {
            client.setQueryData(key, []);
        }

        const { result } = renderHook(() => useRefreshSkillProposals(), {
            wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
        });

        await result.current();

        expect(keys.map((key) => client.getQueryState(key)?.isInvalidated)).toStrictEqual([true, true, true]);
    });
});
