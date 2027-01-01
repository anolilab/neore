"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { MAX_PROJECT_SKILLS } from "@neore/backend/projects/tool-choice-rules";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import type { ListedSkill } from "@/features/skills/components/skill-item";
import { useAction, useCRPC } from "@/lib/lunora/crpc";

import ProjectChoiceFieldset, { useChoiceSaveError } from "./project-choice-fieldset";

/**
 * Which of their skills the chats of this project use: the signed-in person's own choice, made and saved as the one of servers is
 * (`project-tools-option.tsx`), by the skill's id, so a rename keeps matching. A skill switched off is listed too: a bot can bring it, and
 * the choice narrows a bot's skills as well.
 */
const ProjectSkillsOption: FC<{ projectId: string }> = ({ projectId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const onError = useChoiceSaveError();
    const getSkills = useAction(api.skills.functions.getSkills);
    const { data: session } = useAuthSession();
    const args = { projectId: projectId as Id<"projects"> };
    const choice = useQuery(crpc.projects.skill_choice.getProjectSkillChoice.queryOptions(args, { live: false }));
    const skills = useQuery({
        queryFn: async (): Promise<ListedSkill[]> => await getSkills({ sortBy: "alphabetical" }),
        // The listing depends on the active organization (its shared skills), so each organization reads its own.
        queryKey: ["project-skills-option", "skills", session?.session.activeOrganizationId ?? null],
        staleTime: 0,
    });
    // As for the servers: the refetch is part of the mutation, so a second change is built on the list being saved.
    const save = useMutation(
        crpc.projects.skill_choice.setProjectSkillChoice.mutationOptions({
            onSettled: async () => {
                await queryClient.invalidateQueries({ queryKey: crpc.projects.skill_choice.getProjectSkillChoice.queryKey(args) });
            },
        }),
    );
    const shown = save.isPending ? save.variables.skillIds : (choice.data ?? null);
    // The skills the person has added: their own, an installed one, or a shared one they switched on. One the list names stays, so it can be unticked.
    const offered = (skills.data ?? []).filter(
        (skill) => skill.enabled || skill.isInstalled || skill.userId === session?.user.id || shown?.includes(skill._id) === true,
    );
    // The switched-on ones first, should there be more than a choice can hold.
    const choosable = [...offered.filter((skill) => skill.enabled), ...offered.filter((skill) => !skill.enabled)]
        .slice(0, MAX_PROJECT_SKILLS)
        .map((skill): string => skill._id);

    return (
        <ProjectChoiceFieldset
            choosable={choosable}
            items={offered.map((skill) => {
                return {
                    key: skill._id,
                    name: (
                        <>
                            {skill.name} <span className="text-muted-foreground font-normal">/{skill.slug}</span>
                        </>
                    ),
                    ...(!skill.enabled && { note: t`Switched off. Only a bot that has this skill can use it.` }),
                };
            })}
            loadFailed={choice.isError || (skills.isError && skills.data === undefined)}
            loading={choice.isPending || skills.isPending}
            onChange={(skillIds) => {
                if (skillIds !== null && skillIds.length > MAX_PROJECT_SKILLS) {
                    toast.error(t`A project can list at most ${MAX_PROJECT_SKILLS} skills here.`);

                    return;
                }

                save.mutate({ ...args, skillIds }, { onError });
            }}
            onRetry={() => {
                for (const query of [choice, skills]) {
                    if (query.isError) {
                        void query.refetch();
                    }
                }
            }}
            shown={shown}
            text={{
                all: t`Every skill I have switched on, including ones I add later`,
                description: t`Choose which of your skills the chats in this project can use. This is your own choice, and no one else sees it. It can only narrow what a chat uses.`,
                empty: t`You have no skills yet. Chats in this project use none.`,
                later: t`A skill you add later is left out until you tick it here.`,
                legend: t`Skills for this project`,
                title: t`Skills for this project`,
            }}
        />
    );
};

export default ProjectSkillsOption;
