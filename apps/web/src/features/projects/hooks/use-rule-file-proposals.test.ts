/** After a suggestion is made or decided, every read of the queue is stale: the lists and views with arguments too. */
import { lunoraQueryOptions } from "@lunora/react";
import { api } from "@neore/backend/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { useRefreshRuleFileProposals } from "./use-rule-file-proposals";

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
                projects: {
                    rule_file_proposals: {
                        getRuleFileProposal: leaf(backend.projects.rule_file_proposals.getRuleFileProposal as never),
                        listRuleFileProposals: leaf(backend.projects.rule_file_proposals.listRuleFileProposals as never),
                    },
                },
            };
        },
    };
});

const keyOf = (reference: unknown, args: Record<string, unknown>) => lunoraQueryOptions({} as never, reference as never, args as never).queryKey;

describe(useRefreshRuleFileProposals, () => {
    it("marks a project's list and a suggestion's view stale", async () => {
        const client = new QueryClient();
        const keys = [
            keyOf(api.projects.rule_file_proposals.listRuleFileProposals, { projectId: "project-1" }),
            keyOf(api.projects.rule_file_proposals.getRuleFileProposal, { proposalId: "proposal-1" }),
        ];

        for (const key of keys) {
            client.setQueryData(key, []);
        }

        const { result } = renderHook(() => useRefreshRuleFileProposals(), {
            wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children),
        });

        await result.current();

        expect(keys.map((key) => client.getQueryState(key)?.isInvalidated)).toStrictEqual([true, true]);
    });
});
