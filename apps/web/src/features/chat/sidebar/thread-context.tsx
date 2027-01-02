import { useLingui } from "@lingui/react/macro";
import { capabilityOf, isAvailable } from "@neore/ai/capabilities";
import type { ThreadPermissionMode } from "@neore/backend/chat/permission-mode";
import { useUnlockProof } from "@neore/client-runtime";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import {
    BookOpenIcon,
    BrainIcon,
    CoinsIcon,
    FolderSimpleIcon,
    GitPullRequestIcon,
    MonitorIcon,
    RadioButtonIcon,
    ShieldCheckIcon,
    SparkleIcon,
    TargetIcon,
} from "@phosphor-icons/react";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useRef, useState } from "react";

import { formatTokenCount } from "@/components/model-picker/utilities";
import useThreadUsage from "@/features/chat/core/hooks/use-thread-usage";
import { useThreadGoal } from "@/features/chat/goal/use-thread-goal";
import { agentName } from "@/features/chat/host/agent-name";
import HostGuidance from "@/features/chat/host/host-guidance";
import ContextRow from "@/features/chat/sidebar/context-row";
import HelperAgentsRow from "@/features/chat/sidebar/helper-agents-row";
import { HostBranchRow, LatestChangesRow, PlanLeftRow, SideQuestionsRow } from "@/features/chat/sidebar/host-context-rows";
import type { KeepAfterMergeMark } from "@/features/chat/sidebar/keep-after-merge";
import KeepAfterMerge from "@/features/chat/sidebar/keep-after-merge";
import ThreadIssues from "@/features/chat/sidebar/thread-issues";
import { useShownPermissionMode } from "@/features/chat/thread/composer-permission-mode";
import ThreadPullRequests from "@/features/develop/components/thread-pull-requests";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";
import { useProject } from "@/features/projects/hooks/use-projects";
import useCachedModelName from "@/hooks/use-cached-model-name";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

/** What the box reads off the thread record the Thread tab already holds. */
export interface ThreadContextRecord {
    /** After an agent switch, the agent's model is the one the thread runs on. */
    activeAgent?: { model?: string };
    autoModel?: boolean;
    keepAfterMerge?: KeepAfterMergeMark;
    model?: string;
    projectId?: string;
    runner?: string;
}

/**
 * Where the thread runs and what it is set to, at the top of the Thread tab: the computer, folder and agent of a thread that
 * runs on your computer, the branch it works on, what it changed last, its linked pull requests, the agents it started of its own, the side
 * questions asked and what is left of the agent's plan, its issues, the goal, the model or Auto, the permission mode, the project and the tokens it used.
 * Only the rows that apply are drawn.
 */
const ThreadContext: FC<{ thread: ThreadContextRecord; threadId: string }> = ({ thread, threadId }) => {
    const { i18n, t } = useLingui();
    const { requestTitles } = useRequestWords();
    const crpc = useCRPC();
    const isHydrated = useIsHydrated();
    const contextRef = useRef<HTMLElement>(null);
    const [removedIssue, setRemovedIssue] = useState<string | null>(null);
    const isHostRun = thread.runner === "host";
    const { data: hostSession } = useQuery(crpc.acp.functions.getHostSession.queryOptions(isHostRun ? { threadId } : skipToken));
    const devices = useQuery(crpc.devices.functions.listDevices.queryOptions(hostSession ? {} : skipToken));
    // The header's pull request control asks the same, so this shares its answer: only the owner has a row there.
    const unlockProof = useUnlockProof(threadId);
    const { data: access } = useQuery(crpc.chat.sharing.getThreadAccess.queryOptions({ threadId: threadId as never, unlockProof }));
    const issues = useQuery(crpc.source_control.issue_threads.listForThread.queryOptions(access?.isOwner === true ? { threadId, unlockProof } : skipToken));
    // Here and not in the list: the live query can take the list away before the answer arrives, and its callbacks with it.
    const removeIssue = useMutation(crpc.source_control.issue_threads.removeLink.mutationOptions());
    const goal = useThreadGoal(threadId);
    const usage = useThreadUsage(threadId);
    const permissionMode = useShownPermissionMode();
    const project = useProject(thread.projectId as never);
    // The model the composer and the next turn use: the active agent's, and Auto only without one (`use-model-combobox.ts`).
    const model = thread.activeAgent?.model ?? thread.model;
    const isAuto = thread.autoModel === true && !thread.activeAgent;
    const modelName = useCachedModelName(model);

    // The server has none of these reads, and the browser may have them before React takes this panel over: it would rebuild the panel.
    if (!isHydrated) {
        return null;
    }

    const permissionLabels: Record<ThreadPermissionMode, string> = {
        auto: t`Auto`,
        full: t`Full access`,
        supervised: t`Supervised`,
    };
    // "Device removed" only once the list has answered without it; while it loads, or if it failed, the folder stands alone.
    const deviceName = devices.isSuccess ? (devices.data.find((device) => device._id === hostSession?.deviceId)?.name ?? t`Device removed`) : undefined;
    const totalTokens = usage?.totalTokens ?? 0;

    return (
        <section
            aria-label={t`Context`}
            className="surface-flat overflow-hidden rounded-xl outline-none"
            data-slot="thread-context"
            ref={contextRef}
            tabIndex={-1}
        >
            {hostSession && (
                <ContextRow icon={MonitorIcon} label={t`Computer`}>
                    {/* A device revoked since keeps its session readable: say so rather than show the folder as the computer. */}
                    {deviceName !== undefined && <span className="me-1.5 font-medium">{deviceName}</span>}
                    <span className="text-muted-foreground font-mono text-xs">{hostSession.folderLabel}</span>
                    <span className="text-muted-foreground block text-xs">
                        {agentName(hostSession.agentLabel, hostSession.modelName)}
                        {hostSession.liveStreamId && (
                            <>
                                {" · "}
                                {/* A turn is live from the moment it is sent, before the computer picks it up: "In progress" covers both. */}
                                <span className="text-primary-text">{t`In progress`}</span>
                            </>
                        )}
                    </span>
                </ContextRow>
            )}

            {hostSession && (
                <>
                    <HostBranchRow ended={hostSession.status === "ended"} worktree={hostSession.worktree} />
                    <LatestChangesRow />
                </>
            )}

            {/* Linked pull requests and the Link button, as in the header; keyed so a thread switch starts fresh. Owner only, as there. */}
            {access?.isOwner === true && (
                <ContextRow icon={GitPullRequestIcon} label={requestTitles}>
                    <ThreadPullRequests key={threadId} threadId={threadId} />
                    <KeepAfterMerge key={`keep-${threadId}`} mark={thread.keepAfterMerge} threadId={threadId} />
                </ContextRow>
            )}

            {hostSession && (
                <>
                    <HelperAgentsRow
                        liveStreamId={hostSession.liveStreamId}
                        reportsHelpers={isAvailable(capabilityOf(hostSession.capabilities, "subagents.ownChildren"))}
                        threadId={threadId}
                    />
                    <SideQuestionsRow threadId={threadId} />
                    <PlanLeftRow agentKey={hostSession.agentKey} deviceId={hostSession.deviceId} />
                </>
            )}

            {/* What the agent on that computer is told of the owner's account; theirs alone, like the computer. */}
            {hostSession && access?.isOwner === true && (
                <ContextRow icon={BookOpenIcon} label={t`Told to the agent`}>
                    <HostGuidance key={threadId} threadId={threadId} />
                </ContextRow>
            )}

            {(issues.isError || (issues.data?.length ?? 0) > 0) && (
                <ContextRow icon={RadioButtonIcon} label={t`Issues`}>
                    {issues.isError ? (
                        <p className="text-destructive text-xs" role="alert">
                            {t`Could not load the linked issues.`}
                        </p>
                    ) : (
                        <ThreadIssues
                            fallbackFocus={contextRef}
                            isRemoving={removeIssue.isPending}
                            issues={issues.data ?? []}
                            onRemove={({ id, reference }) =>
                                removeIssue.mutate(
                                    { linkId: id },
                                    { onError: () => showError(t`Could not remove the issue.`), onSuccess: () => setRemovedIssue(reference) },
                                )
                            }
                        />
                    )}
                </ContextRow>
            )}

            {goal && (
                <ContextRow icon={TargetIcon} label={t`Goal`}>
                    <span className="line-clamp-2">{goal.text}</span>
                    <span className="text-muted-foreground block font-mono text-xs tabular-nums">
                        {/* `round` counts finished rounds: an active goal is on the next one, as the goal note says. */}
                        {goal.status === "active" ? Math.min(goal.round + 1, goal.maxRounds) : goal.round}/{goal.maxRounds}
                    </span>
                </ContextRow>
            )}

            {/* A thread on your computer runs the coding agent's own model; the agent row above says which. */}
            {!isHostRun && (model || isAuto) && (
                <ContextRow icon={isAuto ? SparkleIcon : BrainIcon} label={t`Model`}>
                    {isAuto ? t`Auto` : (modelName ?? model)}
                </ContextRow>
            )}

            {permissionMode && (
                <ContextRow icon={ShieldCheckIcon} label={t`Permission mode`}>
                    {permissionLabels[permissionMode]}
                </ContextRow>
            )}

            {project && (
                <ContextRow icon={FolderSimpleIcon} label={t`Project`}>
                    {project.title}
                </ContextRow>
            )}

            {totalTokens > 0 && (
                <ContextRow icon={CoinsIcon} label={t`Tokens`}>
                    <span className="font-mono tabular-nums">{formatTokenCount(totalTokens, i18n.locale)}</span>
                </ContextRow>
            )}
            {/* Here and not in the issues row: the row goes away with its last issue. */}
            <span className="sr-only" role="status">
                {removedIssue !== null && t`Removed the issue ${removedIssue}.`}
            </span>
        </section>
    );
};

export default ThreadContext;
