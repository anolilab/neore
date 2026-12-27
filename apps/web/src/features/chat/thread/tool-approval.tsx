"use client";

/**
 * ToolApproval — rendered in place of a tool call the agent paused on because
 * the tool's permission is `ask`. Approve runs it once, Deny tells the model it
 * was refused, Always allow runs it and stores `auto` for that tool, and Allow for
 * 1 hour / today runs it and lets that tool run unasked until the time is up (the
 * allow is the backend's, `chat/lib/tool-permission-grants.ts`). A device tool is
 * approved again on the device, so it offers neither. A tool that sends or pays offers no "Always allow"
 * (`isSendOrPayTool`).
 *
 * Every answer resumes the agent run server-side (`respondToToolApproval`), which
 * opens a fresh stream the thread's streaming placeholder picks up.
 *
 * Only the thread owner can answer: the tool runs with the owner's MCP servers
 * and keys. Anyone else sees the request read-only.
 */

import { Plural, useLingui } from "@lingui/react/macro";
import type { ArgsOf } from "@lunora/react";
import { MODEL_LOOKUP } from "@neore/ai/models";
import { REMOVED_SERVER_TOOL_NAME } from "@neore/ai/utils";
import type { AgentInput } from "@neore/backend/agent-creation-input";
import type { api } from "@neore/backend/api";
import type { ChatMove } from "@neore/backend/chat/arrange-chats-input";
import { isSendOrPayTool } from "@neore/backend/chat/send-pay-tools";
import type { Id } from "@neore/backend/dataModel";
import type { FollowUpInput } from "@neore/backend/follow-up-input";
import { FOLLOW_UP_MIN_AHEAD_MS, parseFollowUpInstant } from "@neore/backend/follow-up-time";
import { MIN_RECURRENCE_INTERVAL_MS } from "@neore/backend/triggers/cron";
import type { ToolPart } from "@neore/chat-ui/types";
import { resolveDeviceToolName } from "@neore/chat-ui/utils/device-tool-name";
import { resolveMcpToolName } from "@neore/chat-ui/utils/mcp-tool-name";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useState } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { RequestCard } from "@/features/chat/requests/request-card";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import { hasUnseenAlarm, UnseenText } from "../host/unseen-text";
import ArrangeChatsDetails, { readChatMoves } from "./arrange-chats-details";
import ConnectorSignInGate from "./connector-sign-in-approval";
import CreateAgentDetails, { readCreateAgentInput } from "./create-agent-details";
import FollowUpDetails, { readFollowUpInput } from "./follow-up-details";
import { nextFiring, usableTimeZone } from "./follow-up-schedule";
import ProjectUpdateDetails, { readProjectUpdateInput } from "./project-update-details";
import StackMergeDetails, { readStackMergeInput } from "./stack-merge-details";
import type { ToolApprovalDecision, ToolApprovalViewProps } from "./tool-approval-view";
import { ToolApprovalView } from "./tool-approval-view";

const TOOL_PREFIX_RE = /^tool-/;

export interface ToolApprovalCardProps extends Omit<ToolApprovalViewProps, "disabled" | "onRespond" | "submitted"> {
    approvalId: string | undefined;
    /** Asked before an Approve is sent; `false` holds it back (the card has just refreshed what it shows, and needs another click). */
    beforeApprove?: () => boolean;
    /** The thread the request is recorded on: the answer is checked on that thread's latest turn. */
    threadId: string | undefined;
}

/** The request and its answers, for a tool call in this thread or a sub-agent's. */
export const ToolApprovalCard: FC<ToolApprovalCardProps> = ({
    approvalId,
    approveBlocked = false,
    beforeApprove,
    canAllowForAPeriod,
    canAlwaysAllow = true,
    details,
    hasHiddenText,
    heading,
    input,
    inputHidesText,
    isOwner,
    onceOnly = false,
    runtimeTool,
    server,
    threadId,
    tool,
}) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const [submitted, setSubmitted] = useState<ToolApprovalDecision | null>(null);
    const { isPending, mutate } = useMutation(crpc.chat.tool_permissions.respondToToolApproval.mutationOptions());
    const isDisabled = !approvalId || !threadId || isPending || submitted !== null;

    const respond = (decision: ToolApprovalDecision) => {
        if (!approvalId || !threadId) {
            return;
        }

        if (decision === "approve" && beforeApprove?.() === false) {
            return;
        }

        setSubmitted(decision);
        mutate(
            { approvalId, decision, threadId: threadId as Id<"threads"> },
            {
                onError: (error) => {
                    setSubmitted(null);
                    showError(error instanceof Error ? error : t`Could not send your answer. Please try again.`);
                },
            },
        );
    };

    return (
        <ToolApprovalView
            approveBlocked={approveBlocked}
            canAllowForAPeriod={canAllowForAPeriod}
            canAlwaysAllow={canAlwaysAllow}
            details={details}
            disabled={isDisabled}
            hasHiddenText={hasHiddenText}
            heading={heading}
            input={input}
            inputHidesText={inputHidesText}
            isOwner={isOwner}
            onceOnly={onceOnly}
            onRespond={respond}
            renderCard={(content, headingId) => (
                <RequestCard isAnswered={submitted !== null} isOpen={isOwner} labelledBy={headingId}>
                    {content}
                </RequestCard>
            )}
            runtimeTool={runtimeTool}
            server={server}
            submitted={submitted}
            tool={tool}
        />
    );
};

/**
 * The memories a confirmed `forget` call deletes: the texts the user is shown are the texts the delete checks. An id named
 * twice with the same text shows once; each row keeps its id as its key, with its place as the tiebreak only when one id
 * comes with different texts (the delete then refuses that id and offers it again).
 */
const forgetEntries = (input: unknown): { key: string; text: string }[] => {
    const memories = (input as { memories?: unknown } | undefined)?.memories;
    const entries = Array.isArray(memories)
        ? memories.flatMap((memory: { id?: unknown; text?: unknown }) =>
              typeof memory?.id === "string" && typeof memory.text === "string" ? [{ id: memory.id, text: memory.text }] : [],
          )
        : [];
    const shown = entries.filter((entry, index) => entries.findIndex((other) => other.id === entry.id && other.text === entry.text) === index);

    return shown.map((entry, index) => {
        const sharesId = shown.some((other) => other !== entry && other.id === entry.id);

        return { key: sharesId ? `${entry.id}:${String(index)}` : entry.id, text: entry.text };
    });
};

interface ArrangeChatsApprovalProps {
    approvalId: string | undefined;
    input: unknown;
    isOwner: boolean;
    moves: ChatMove[];
    threadId: string | undefined;
    tool: string;
}

/** The card of an `arrangeChats` call. Approve waits for the chats' titles: without them the person would approve a list of ids. */
const ArrangeChatsApproval: FC<ArrangeChatsApprovalProps> = ({ approvalId, input, isOwner, moves, threadId, tool }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const named = {
        chatIds: [...new Set(moves.flatMap((move) => move.chatIds))],
        collectionIds: [...new Set(moves.flatMap(({ collectionId }) => collectionId ?? []))],
    };
    const { data, isError, refetch } = useQuery(
        crpc.chat.sidebar_agent.describeArrangement.queryOptions(isOwner && threadId ? { ...named, threadId: threadId as Id<"threads"> } : skipToken),
    );
    const retry = (): void => {
        refetch().catch(() => undefined);
    };

    return (
        <ToolApprovalCard
            approvalId={approvalId}
            approveBlocked={data === undefined}
            canAllowForAPeriod={false}
            details={<ArrangeChatsDetails isOwner={isOwner} moves={moves} names={data} onRetry={isError ? retry : undefined} />}
            hasHiddenText={hasUnseenAlarm(
                [],
                [...(data?.chats.map((chat) => chat.title) ?? []), ...(data?.collections.map((collection) => collection.name) ?? [])],
            )}
            heading={t`Arrange your chats?`}
            input={input}
            isOwner={isOwner}
            onceOnly
            threadId={threadId}
            tool={tool}
        />
    );
};

/** The longest the card waits before it reads the time again. */
const REFRESH_MAX_MS = 10 * 60_000;

interface FollowUpApprovalProps {
    approvalId: string | undefined;
    followUp: FollowUpInput;
    input: unknown;
    isOwner: boolean;
    threadId: string | undefined;
    tool: string;
}

/**
 * The card of a follow-up. Its times are shown in the person's own zone from their settings, so Approve waits until those have
 * loaded: before that the card could only guess the zone. A loaded setting with no usable zone falls back to the browser's.
 */
const FollowUpApproval: FC<FollowUpApprovalProps> = ({ approvalId, followUp, input, isOwner, threadId, tool }) => {
    const { t } = useLingui();
    const { data: settings, error, isError, refetch } = useUserSettings();
    // The person's zone is known once settings have loaded, even when a later refresh failed: what is held is still theirs.
    const settingsLoaded = settings !== undefined;
    const refetchSettings = (): undefined => {
        refetch().catch(() => undefined);
    };
    // The card shows the first run the approval will set, which is read at NOW and moves on while the card waits: the first firing that is
    // far enough ahead (`nextFiring`), so a run that comes within the minimum interval is replaced by the one after it before it passes.
    const [now, setNow] = useState(() => Date.now());
    const nextRun = followUp.kind === "task" ? nextFiring(followUp.cron ?? "", now, followUp.timezone) : null;
    const reminderAt = followUp.kind === "reminder" ? parseFollowUpInstant(followUp.when ?? "") : undefined;
    // The creating write refuses a reminder under its minimum lead (`followUpProblem`, the same constant), so one that has got that close
    // is not offered for approval.
    const tooClose = reminderAt !== undefined && reminderAt < now + FOLLOW_UP_MIN_AHEAD_MS;

    useEffect(() => {
        const refresh = () => setNow(Date.now());
        const onVisibility = () => {
            if (document.visibilityState !== "hidden") {
                refresh();
            }
        };
        // Just after the shown run gets within the minimum interval (the first run then moves to the next firing), or just after the
        // reminder gets too close, and at least every ten minutes; a tab in the background may hold the timer back, which the
        // visibility event and the check on Approve cover.
        const reminderChangesAt = reminderAt !== undefined && !tooClose ? reminderAt - FOLLOW_UP_MIN_AHEAD_MS : null;
        const changesAt = nextRun === null ? reminderChangesAt : nextRun - MIN_RECURRENCE_INTERVAL_MS;
        const delay = changesAt === null ? REFRESH_MAX_MS : Math.min(Math.max(changesAt - now + 1000, 1000), REFRESH_MAX_MS);
        const timer = setTimeout(refresh, delay);

        document.addEventListener("visibilitychange", onVisibility);

        return () => {
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", onVisibility);
        };
    }, [now, nextRun, reminderAt, tooClose]);

    // An approval creates from the time it is sent: a first run that is no longer the one shown (it came within the minimum interval or
    // passed), or a reminder that has got too close, since the card was last read is refreshed first, and the person looks again.
    const approveIfCurrent = (): boolean => {
        const current = Date.now();
        const stale =
            followUp.kind === "task"
                ? nextFiring(followUp.cron ?? "", current, followUp.timezone) !== nextRun
                : reminderAt !== undefined && reminderAt < current + FOLLOW_UP_MIN_AHEAD_MS;

        if (stale) {
            setNow(current);

            return false;
        }

        return true;
    };
    // A schedule or a time the card cannot work out is one the person cannot be shown, so it cannot be approved here.
    const unreadable = followUp.kind === "task" ? nextRun === null : reminderAt === undefined;

    return (
        <ToolApprovalCard
            approvalId={approvalId}
            approveBlocked={!settingsLoaded || unreadable || tooClose}
            beforeApprove={approveIfCurrent}
            canAllowForAPeriod={false}
            details={
                <FollowUpDetails
                    followUp={followUp}
                    isOwner={isOwner}
                    nextRun={nextRun}
                    settingsError={!settingsLoaded && isError ? { message: error.message, retry: refetchSettings } : null}
                    timeZone={settingsLoaded ? usableTimeZone(settings?.timezone) : null}
                    tooClose={tooClose}
                    unreadable={unreadable}
                />
            }
            heading={t`Set up this follow-up?`}
            input={input}
            isOwner={isOwner}
            onceOnly
            threadId={threadId}
            tool={tool}
        />
    );
};

interface CreateAgentApprovalProps {
    agent: AgentInput;
    approvalId: string | undefined;
    input: unknown;
    isOwner: boolean;
    threadId: string | undefined;
    tool: string;
}

/**
 * The card of a proposed agent. Its extra tools are named as the skill editor names them, and those the person's settings run
 * without asking are flagged, so Approve waits until both are known. A new agent's text reaches later prompts: all of it is shown,
 * and it is approved or denied once, never allowed ahead.
 */
const CreateAgentApproval: FC<CreateAgentApprovalProps> = ({ agent, approvalId, input, isOwner, threadId, tool }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const wantsTools = isOwner && (agent.additionalTools?.length ?? 0) > 0;
    const registryQuery = useQuery(crpc.skills.functions.getAvailableSkillTools.queryOptions(wantsTools ? {} : skipToken));
    const permissionsQuery = useQuery(crpc.chat.tool_permissions.getToolPermissionSettings.queryOptions(wantsTools ? {} : skipToken));
    const { data: registry } = registryQuery;
    const { data: permissions } = permissionsQuery;
    const failed = [registryQuery, permissionsQuery].filter((query) => query.isError);
    const tools = (agent.additionalTools ?? []).map((name) => {
        const builtIn = permissions?.builtIn.find((candidate) => candidate.name === name);

        return {
            label: registry?.find((candidate) => candidate.name === name)?.description ?? name,
            name,
            // The setting, its default, or a timed allow in force. The organization's cap and the chat's mode are decided at run time.
            mayRunUnasked:
                builtIn !== undefined &&
                ((permissions?.overrides[builtIn.key] ?? builtIn.defaultMode) === "auto" || Object.hasOwn(permissions?.grants ?? {}, builtIn.key)),
        };
    });
    // A chat no longer the owner's alone stores the call without its text (`private-tool-results.ts`): nothing to approve.
    const approveBlocked = agent.instructions === "" || (wantsTools && (registry === undefined || permissions === undefined));

    return (
        <ToolApprovalCard
            approvalId={approvalId}
            approveBlocked={approveBlocked}
            canAllowForAPeriod={false}
            details={
                <CreateAgentDetails
                    agent={agent}
                    isOwner={isOwner}
                    onRetry={
                        failed.length > 0
                            ? () => {
                                  for (const query of failed) {
                                      void query.refetch();
                                  }
                              }
                            : undefined
                    }
                    tools={tools}
                />
            }
            heading={t`Create this agent?`}
            input={input}
            isOwner={isOwner}
            onceOnly
            threadId={threadId}
            tool={tool}
        />
    );
};

interface DelegationApprovalProps {
    approvalId: string | undefined;
    input: unknown;
    isOwner: boolean;
    threadId: string | undefined;
    tool: string;
}

/** The card of a delegation: which model the sub-agent runs on, when its role or skill names one of its own. The call asks for that even where it is allowed. */
const DelegationApproval: FC<DelegationApprovalProps> = ({ approvalId, input, isOwner, threadId, tool }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { host, role, skill } = (input ?? {}) as { host?: unknown; role?: string; skill?: string };
    // A worker on a computer runs that computer's agent: no model of the person's is involved.
    const names = isOwner && threadId !== undefined && host === undefined && (typeof role === "string" || typeof skill === "string");
    const { data: modelId } = useQuery(
        crpc.sub_agents.delegation_model.getDelegationModel.queryOptions(
            names
                ? {
                      ...(typeof role === "string" && { role: role as ArgsOf<typeof api.sub_agents.delegation_model.getDelegationModel>["role"] }),
                      ...(typeof skill === "string" && { skill }),
                      threadId: threadId as Id<"threads">,
                  }
                : skipToken,
        ),
    );
    const modelName = modelId ? (MODEL_LOOKUP.get(modelId)?.name ?? modelId) : undefined;

    return (
        <ToolApprovalCard
            approvalId={approvalId}
            canAllowForAPeriod
            heading={modelName ? t`Allow "${tool}" to run on ${modelName}?` : t`Allow "${tool}"?`}
            input={input}
            isOwner={isOwner}
            threadId={threadId}
            tool={tool}
        />
    );
};

const ToolApproval: FC<{ part: ToolPart }> = ({ part }) => {
    const { t } = useLingui();
    const { requestNoun, requestNouns } = useRequestWords();
    const { thread, threadId } = useChatThread();
    const { data: sessionData } = useAuthSession();

    const mcp = resolveMcpToolName(part);
    // Both names went with a deleted account's server (`resolveMcpToolName`).
    const removedLabel = t`Tool`;
    const server = mcp?.serverRemoved ? removedLabel : mcp?.serverName;
    const tool = mcp?.toolName === REMOVED_SERVER_TOOL_NAME ? removedLabel : (mcp?.toolName ?? part.type.replace(TOOL_PREFIX_RE, ""));
    // A public viewer's thread copy has no `userId`, so it never matches.
    const isOwner = !!thread?.userId && thread.userId === sessionData?.user?.id;

    // A confirmed `forget` names its memories; a lookup that asks (the tool set to Ask) is shown as any other call.
    const forgotten = !mcp && tool === "forget" ? forgetEntries(part.input) : [];

    if (forgotten.length > 0) {
        return (
            <ToolApprovalCard
                approvalId={part.approval?.id}
                canAllowForAPeriod={false}
                details={
                    // The memories are the owner's: anyone else viewing the chat sees how many, never what they say.
                    isOwner ? (
                        <ul aria-label={t`Memories to forget`} className="mt-2 list-disc space-y-1 pl-5 text-sm text-amber-900 dark:text-amber-100">
                            {forgotten.map((entry: { key: string; text: string }) => (
                                <li key={entry.key}>
                                    <UnseenText kind="prose" text={entry.text} />
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="mt-2 text-sm text-amber-900 dark:text-amber-100">
                            <Plural
                                one="# memory is waiting for the chat owner to confirm."
                                other="# memories are waiting for the chat owner to confirm."
                                value={forgotten.length}
                            />
                        </p>
                    )
                }
                heading={t`Forget these memories?`}
                input={part.input}
                isOwner={isOwner}
                onceOnly
                threadId={threadId}
                tool={tool}
            />
        );
    }

    // A follow-up the agent proposes: the exact schedule and prompt that will be stored, approved or denied once, never allowed ahead.
    const followUp = !mcp && tool === "scheduleFollowUp" ? readFollowUpInput(part.input) : null;

    // A merge of a stacked pull request lands every one it lists: the card shows that list, the only one the run may merge, once.
    const stackMerge = !mcp && tool === "mergePullRequest" ? readStackMergeInput(part.input) : null;

    if (stackMerge !== null) {
        return (
            <ToolApprovalCard
                approvalId={part.approval?.id}
                canAllowForAPeriod={false}
                details={<StackMergeDetails stack={stackMerge} />}
                heading={
                    stackMerge.pullRequests.length === 1
                        ? t`Merge this ${requestNoun}?`
                        : t`Merge these ${String(stackMerge.pullRequests.length)} ${requestNouns}?`
                }
                input={part.input}
                isOwner={isOwner}
                onceOnly
                threadId={threadId}
                tool={tool}
            />
        );
    }

    if (followUp !== null) {
        return <FollowUpApproval approvalId={part.approval?.id} followUp={followUp} input={part.input} isOwner={isOwner} threadId={threadId} tool={tool} />;
    }

    const agent = !mcp && tool === "createAgent" ? readCreateAgentInput(part.input) : null;

    if (agent !== null) {
        return <CreateAgentApproval agent={agent} approvalId={part.approval?.id} input={part.input} isOwner={isOwner} threadId={threadId} tool={tool} />;
    }

    const moves = !mcp && tool === "arrangeChats" ? readChatMoves(part.input) : null;

    if (moves !== null) {
        return <ArrangeChatsApproval approvalId={part.approval?.id} input={part.input} isOwner={isOwner} moves={moves} threadId={threadId} tool={tool} />;
    }

    if (!mcp && tool === "delegateToSubAgent") {
        return <DelegationApproval approvalId={part.approval?.id} input={part.input} isOwner={isOwner} threadId={threadId} tool={tool} />;
    }

    // A change to the chat's project: the exact text that will be stored, approved or denied once.
    const projectUpdate = !mcp && tool === "updateProject" ? readProjectUpdateInput(part.input) : null;

    if (projectUpdate !== null) {
        return (
            <ToolApprovalCard
                approvalId={part.approval?.id}
                canAllowForAPeriod={false}
                details={<ProjectUpdateDetails isOwner={isOwner} update={projectUpdate} />}
                heading={t`Change the project of this chat?`}
                input={part.input}
                isOwner={isOwner}
                onceOnly
                threadId={threadId}
                tool={tool}
            />
        );
    }

    const plain = (
        <ToolApprovalCard
            approvalId={part.approval?.id}
            canAllowForAPeriod={resolveDeviceToolName(part) === null}
            // An MCP or connector tool that sends or pays asks every time.
            canAlwaysAllow={!mcp || !isSendOrPayTool(mcp.toolName)}
            heading={server ? t`Allow "${tool}" from ${server}?` : t`Allow "${tool}"?`}
            input={part.input}
            isOwner={isOwner}
            // What tells a computer's file write from a server's tool of the same name: the name the run gave it.
            runtimeTool={part.type.replace(TOOL_PREFIX_RE, "")}
            threadId={threadId}
            tool={tool}
        />
    );

    // A connector tool's call may be waiting for the connector's sign-in rather than a decision: the server says so.
    return mcp ? (
        <ConnectorSignInGate approvalId={part.approval?.id} isOwner={isOwner} threadId={threadId} tool={tool}>
            {plain}
        </ConnectorSignInGate>
    ) : (
        plain
    );
};

export default ToolApproval;
