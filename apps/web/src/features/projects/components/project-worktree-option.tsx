"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Label } from "@neore/ui/components/label";
import { Switch } from "@neore/ui/components/switch";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useId } from "react";
import { toast } from "sonner";

import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC } from "@/lib/lunora/crpc";

/** The PostHog flag that shows the option. Off unless it is turned on; a thread already in a worktree keeps showing it either way. */
export const HOST_WORKTREES_FLAG = "host-worktrees";

/** `error.data.code` of a choice refused because the person already keeps the most options (`WORKTREE_OPTION_FULL`). */
const OPTION_FULL = "WORKTREE_OPTION_FULL";

/**
 * Whether each new coding-agent thread in this project gets its own git worktree: saved as it changes, for a saved project only. A personal
 * project's choice is the project's; an organization project's is the signed-in person's own. It is read only when its dialog is open, and
 * not at all while the flag is off. The computer's own switch for the folder still decides whether a start can make the folder.
 */
const ProjectWorktreeOption: FC<{ projectId: string }> = ({ projectId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const baseId = useId();
    const flagOn = useFeatureFlagEnabled(HOST_WORKTREES_FLAG) === true;
    const args = { projectId: projectId as Id<"projects"> };
    const option = useQuery(crpc.acp.worktree_option.getProjectWorktreeOption.queryOptions(flagOn ? args : skipToken, { live: false }));
    const save = useMutation(crpc.acp.worktree_option.setProjectWorktreeOption.mutationOptions());

    if (!flagOn) {
        return null;
    }

    const changeTo = (enabled: boolean) => {
        save.mutate(
            { ...args, enabled },
            {
                onError: (error) => {
                    const code = (error as { data?: { code?: unknown } } | null)?.data?.code;

                    toast.error(
                        code === OPTION_FULL ? t`Too many projects have this turned on. Turn it off in one first.` : t`The change was not saved. Try again.`,
                    );
                },
                onSettled: async () => {
                    await queryClient.invalidateQueries({ queryKey: crpc.acp.worktree_option.getProjectWorktreeOption.queryKey(args) });
                },
            },
        );
    };

    // The saved value until a change is on its way, then the one being saved: the switch never flips back and forth under the finger.
    const checked = save.isPending ? save.variables.enabled : option.data === true;

    return (
        <div className="border-border/50 space-y-3 border-t pt-5">
            <div className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                    <Label className="text-sm font-medium" htmlFor={`${baseId}-switch`}>
                        {t`A worktree for each thread`}
                    </Label>
                    <p className="text-muted-foreground text-xs" id={`${baseId}-description`}>
                        {t`Each new coding-agent thread in this project works in its own copy of the folder, on a branch of its own, so two threads in one repository do not edit the same files. In an organization's project this is your own choice, and no one else sees it.`}
                    </p>
                    <p className="text-muted-foreground text-xs">
                        {t`The computer must allow worktrees for the folder (Folder features, in the Neore desktop app), and run a version that supports them. Otherwise a new thread here does not start, and says why.`}
                    </p>
                </div>
                <Switch
                    aria-describedby={`${baseId}-description`}
                    checked={checked}
                    disabled={option.isPending || option.isError}
                    id={`${baseId}-switch`}
                    onCheckedChange={changeTo}
                />
            </div>
        </div>
    );
};

export default ProjectWorktreeOption;
