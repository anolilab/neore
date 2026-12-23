import type { Id } from "@neore/backend/dataModel";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";

/** What waits on the caller: on their own skills, and for an organization's admin on its shared ones. Not live (`NEVER_LIVE`): suggestions are written from other people's shards. */
export const useSkillProposalInbox = (enabled: boolean) => {
    const crpc = useCRPC();

    return useQuery(crpc.skills.proposals.listSkillProposals.queryOptions(enabled ? {} : skipToken));
};

export const useSkillProposals = (skillId: string) => {
    const crpc = useCRPC();

    return useQuery(crpc.skills.proposals.listSkillProposals.queryOptions({ skillId: skillId as Id<"skills"> }));
};

export const useSkillProposal = (proposalId: string) => {
    const crpc = useCRPC();

    return useQuery(crpc.skills.proposals.getSkillProposal.queryOptions({ proposalId: proposalId as Id<"contentProposals"> }));
};

/** Reads every suggestion list and view again, after one was made or decided. */
export const useRefreshSkillProposals = () => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();

    return async (): Promise<void> => {
        // The key without its arguments: with them it would match only the read made with none.
        await Promise.all(
            [crpc.skills.proposals.listSkillProposals, crpc.skills.proposals.getSkillProposal].map(
                async (procedure) => await queryClient.invalidateQueries({ queryKey: procedure.queryKey().slice(0, 2) }),
            ),
        );
    };
};

export const useDecideSkillProposal = () => {
    const crpc = useCRPC();
    const refresh = useRefreshSkillProposals();

    return useMutation(crpc.skills.proposals.decideSkillProposal.mutationOptions({ onSettled: refresh }));
};
