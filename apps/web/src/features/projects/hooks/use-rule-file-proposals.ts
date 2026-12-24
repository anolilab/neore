import type { Id } from "@neore/backend/dataModel";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";

/** Pending suggestions for the owner, else the caller's own. Not live (`NEVER_LIVE`): written from other people's shards. */
export const useRuleFileProposals = (projectId: string) => {
    const crpc = useCRPC();

    return useQuery(crpc.projects.rule_file_proposals.listRuleFileProposals.queryOptions({ projectId: projectId as Id<"projects"> }));
};

export const useRuleFileProposal = (proposalId: string) => {
    const crpc = useCRPC();

    return useQuery(crpc.projects.rule_file_proposals.getRuleFileProposal.queryOptions({ proposalId: proposalId as Id<"contentProposals"> }));
};

/** Reads every suggestion list and view again, after one was made or decided. */
export const useRefreshRuleFileProposals = () => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();

    return async (): Promise<void> => {
        // The key without its arguments: with them it would match only the read made with none.
        await Promise.all(
            [crpc.projects.rule_file_proposals.listRuleFileProposals, crpc.projects.rule_file_proposals.getRuleFileProposal].map(
                async (procedure) => await queryClient.invalidateQueries({ queryKey: procedure.queryKey().slice(0, 2) }),
            ),
        );
    };
};

export const useDecideRuleFileProposal = () => {
    const crpc = useCRPC();
    const refresh = useRefreshRuleFileProposals();

    return useMutation(crpc.projects.rule_file_proposals.decideRuleFileProposal.mutationOptions({ onSettled: refresh }));
};

export const useCreateRuleFileProposal = () => {
    const crpc = useCRPC();
    const refresh = useRefreshRuleFileProposals();

    return useMutation(crpc.projects.rule_file_proposals.createRuleFileProposal.mutationOptions({ onSuccess: refresh }));
};
