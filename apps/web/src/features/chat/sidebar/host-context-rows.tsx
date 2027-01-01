"use client";

/**
 * The rows of the Context box that only a coding agent's chat has. `ThreadContext` draws them for the chat's owner alone: the host session
 * they hang on is answered to nobody else. A row with nothing to say is not drawn.
 */

import { Plural, useLingui } from "@lingui/react/macro";
import { Popover, PopoverTrigger } from "@neore/ui/components/popover";
import { formatNumber } from "@neore/ui/utils/locale-format";
import { ChatCircleDotsIcon, GaugeIcon, GitBranchIcon, PlusMinusIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useId } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useAsideStore } from "@/features/chat/aside/aside-store";
import useOpenAside, { useShowAsideEntry } from "@/features/chat/aside/open-aside";
import { useChatMessages } from "@/features/chat/core/context/chat-context";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { HostWorktreeInfo } from "@/features/chat/host/host-worktree";
import { branchOf, useWorktreeWords, WorktreeDetail } from "@/features/chat/host/host-worktree";
import { turnDiffChannel } from "@/features/chat/thread/turn-diff-request";
import LimitBar from "@/features/usage/components/limit-bar";
import useAgentQuotas from "@/features/usage/hooks/use-agent-quotas";
import { formatPercent } from "@/features/usage/lib/format";
import { getNativeDeviceStatus } from "@/lib/native/device-bridge";
import { useNativeCapability } from "@/lib/native/use-native-capability";

import ContextRow from "./context-row";
import { planLeftOf } from "./plan-left";

/** The panel is narrow: the newest few side questions, and the rest stay in their own tab. */
const SHOWN_QUESTIONS = 3;

/** How often the desktop app is asked again which computers it speaks for. */
const PLAN_REFRESH_MS = 60_000;

/** A touch screen gets the 44 px a finger needs; a mouse keeps the panel's density. */
const ACTION_CLASS = "focus-visible:ring-ring rounded-sm outline-none focus-visible:ring-2 pointer-coarse:min-h-11";

const BranchRow: FC<{ branch: string; ended: boolean; worktree: HostWorktreeInfo }> = ({ branch, ended, worktree }) => {
    const { t } = useLingui();
    const { title } = useWorktreeWords(worktree, ended);

    return (
        <ContextRow icon={GitBranchIcon} label={t`Branch`}>
            <Popover>
                <PopoverTrigger
                    render={
                        // A branch is written left to right in every language; a long one is cut here and whole in the popup.
                        <button
                            className={`${ACTION_CLASS} -my-1 block max-w-full truncate py-1 text-left font-mono text-xs hover:underline rtl:text-right`}
                            dir="ltr"
                            type="button"
                        >
                            {branch}
                        </button>
                    }
                />
                <WorktreeDetail ended={ended} worktree={worktree} />
            </Popover>
            <span className="text-muted-foreground block text-xs">{worktree.state === "active" ? t`Its own copy of the folder` : title}</span>
        </ContextRow>
    );
};

/** The branch of the chat's own worktree. A chat that works in the folder itself, or whose worktree failed, has none the server knows. */
export const HostBranchRow: FC<{ ended: boolean; worktree?: HostWorktreeInfo }> = ({ ended, worktree }) => {
    const branch = worktree && branchOf(worktree);

    return worktree === undefined || branch === undefined ? null : <BranchRow branch={branch} ended={ended} worktree={worktree} />;
};

/**
 * What the newest reply that wrote anything changed. No total for the chat: replies each carry their own changes, so a sum would count a
 * file again for every turn that touched it and keep one that a later turn undid, and older replies are not even loaded.
 */
export const LatestChangesRow: FC = () => {
    const { i18n, t } = useLingui();
    const { messages } = useChatMessages();
    const reply = messages.findLast((message) => (message.hostChanges?.files.length ?? 0) > 0);
    const changes = reply?.hostChanges;
    const isEditing = useChatUIStore((state) => reply !== undefined && state.editingMessageId === reply.id);

    if (!reply || !changes) {
        return null;
    }

    const added = changes.files.reduce((sum, file) => sum + file.added, 0);
    const removed = changes.files.reduce((sum, file) => sum + file.removed, 0);

    return (
        <ContextRow icon={PlusMinusIcon} label={t`Latest changes`}>
            <div className="flex flex-wrap items-center gap-x-2">
                <span className="me-auto">
                    <Plural one="# file" other="# files" value={changes.files.length} />{" "}
                    <span className="text-xs tabular-nums" dir="ltr">
                        <span className="text-success-foreground">+{formatNumber(added, i18n.locale)}</span>{" "}
                        <span className="text-destructive">−{formatNumber(removed, i18n.locale)}</span>
                    </span>
                </span>
                {typeof changes.patch === "string" && !isEditing && (
                    // The reply's own list of changes opens its diff, as a file name in the reply does. While the reply is edited that list is
                    // not on the page: a request would wait, and open the diff when the edit ends.
                    <button
                        className={`${ACTION_CLASS} min-h-6 text-xs underline underline-offset-2`}
                        onClick={() => turnDiffChannel.request({ messageId: reply.id })}
                        type="button"
                    >
                        {t`Open diff`}
                    </button>
                )}
            </div>
        </ContextRow>
    );
};

/** The side questions asked in this browser session; each opens on its answer in the Ask tab. */
export const SideQuestionsRow: FC<{ threadId: string }> = ({ threadId }) => {
    const { i18n, t } = useLingui();
    const entries = useAsideStore((state) => state.byThread[threadId]);
    const showEntry = useShowAsideEntry();
    const openAside = useOpenAside();

    if (!entries?.length) {
        return null;
    }

    const count = formatNumber(entries.length, i18n.locale);

    return (
        <ContextRow icon={ChatCircleDotsIcon} label={t`Side questions`}>
            <ul>
                {entries.slice(-SHOWN_QUESTIONS).map((entry) => (
                    <li key={entry.id}>
                        <button
                            // The person's own words, in their own direction: a question mark stays at the end of an English one in a right-to-left page.
                            className={`${ACTION_CLASS} block min-h-6 w-full truncate text-left hover:underline rtl:text-right`}
                            dir="auto"
                            onClick={() => showEntry(entry.id)}
                            title={entry.question}
                            type="button"
                        >
                            {entry.question}
                        </button>
                    </li>
                ))}
            </ul>
            {entries.length > SHOWN_QUESTIONS && (
                <button className={`${ACTION_CLASS} min-h-6 text-xs underline underline-offset-2`} onClick={openAside} type="button">
                    {t`Show all (${count})`}
                </button>
            )}
        </ContextRow>
    );
};

/** What is left of the agent's plan, as the desktop app heard it. In a browser there is nothing to ask, so there is no row. */
export const PlanLeftRow: FC<{ agentKey: string; deviceId: string }> = ({ agentKey, deviceId }) => {
    const { i18n, t } = useLingui();
    const id = useId();
    const isSupported = useNativeCapability("agent-quotas");
    const { data: session } = useAuthSession();
    const quotas = useAgentQuotas();
    const shell = useQuery({
        enabled: isSupported,
        queryFn: async () => (await getNativeDeviceStatus()) ?? null,
        queryKey: ["native", "device-status", session?.user.id ?? null],
        refetchInterval: PLAN_REFRESH_MS,
        staleTime: 0,
    });
    const limits = planLeftOf(quotas.data ?? [], shell.data, { agentKey, deviceId });

    if (limits.length === 0) {
        return null;
    }

    const names = { session: t`Session`, week: t`Week` };

    return (
        <ContextRow icon={GaugeIcon} label={t`Left on your agent's plan`}>
            <ul className="space-y-2">
                {limits.map(({ key, left }) => {
                    const percent = formatPercent(left, i18n.locale || "en");

                    return (
                        <li className="space-y-1" key={key}>
                            <div className="flex items-baseline justify-between gap-2">
                                <span id={`${id}-${key}`}>{names[key]}</span>
                                <span aria-hidden="true" className="text-muted-foreground text-xs tabular-nums">
                                    {percent}
                                </span>
                            </div>
                            <LimitBar labelledBy={`${id}-${key}`} left={left} valueText={t`${percent} left`} />
                        </li>
                    );
                })}
            </ul>
        </ContextRow>
    );
};
