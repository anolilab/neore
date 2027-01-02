"use client";

/**
 * The agents a coding agent started of its own, in the Context box. While its turn runs each is named, by the title of the call that started it, with its
 * state in words. Afterwards only counts, results and times are left: the saved reply holds no name (`backend/lunora/acp/lib/reply-helpers.ts`).
 * Nothing in the chat shows a helper's own work, so no entry is a button. No time runs here: a length shown is the one the computer timed.
 * The server sends both to the chat's owner alone.
 */

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useUnlockProof } from "@neore/client-runtime";
import cn from "@neore/ui/utils/cn";
import { TreeStructureIcon } from "@phosphor-icons/react";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";

import { useChatMessages } from "@/features/chat/core/context/chat-context";
import ContextRow from "@/features/chat/sidebar/context-row";
import formatTurnDuration from "@/features/chat/thread/format-turn-duration";
import type { UIMessage } from "@/lib/agent";
import { useCRPC } from "@/lib/lunora/crpc";

/** The panel is narrow: a few helpers are listed, and the rest are counted. */
const SHOWN_HELPERS = 3;

/** The chat's own reply reads the same body every second; this only keeps the panel going where that reply is not on the page. */
const REFRESH_MS = 3000;

type Helpers = NonNullable<UIMessage["hostHelpers"]>;

type HelperState = "done" | "failed" | "running" | "stopped";

interface RunningHelper {
    durationMs?: number;
    id: string;
    status: HelperState;
    title?: string;
}

interface RunningHelpersProps {
    helpers: { rows: RunningHelper[]; running: number; total: number };
}

/** A helper's state in words, with how long it ran where the computer timed it. */
const useStateWords = (): ((state: HelperState, durationMs: number | undefined) => string) => {
    const { i18n, t } = useLingui();

    return (state, durationMs) => {
        const duration = durationMs === undefined ? undefined : formatTurnDuration(durationMs, i18n.locale);

        switch (state) {
            case "done": {
                return duration === undefined ? t`Done` : t`Done, ${duration}`;
            }
            case "failed": {
                return duration === undefined ? t`Failed` : t`Failed, ${duration}`;
            }
            case "running": {
                return t`Running`;
            }
            default: {
                return t`Stopped`;
            }
        }
    };
};

const More: FC<{ more: number }> = ({ more }) => {
    const { t } = useLingui();

    return more > 0 ? <p className="text-muted-foreground text-xs">{t({ message: plural(more, { one: "# more", other: "# more" }) })}</p> : null;
};

const RunningHelpers: FC<RunningHelpersProps> = ({ helpers }) => {
    const { t } = useLingui();
    const stateOf = useStateWords();
    const { rows, running, total } = helpers;
    const shown = rows.slice(0, SHOWN_HELPERS);
    const label = running > 0 ? t({ message: plural(running, { one: "Helper agents · # running", other: "Helper agents · # running" }) }) : t`Helper agents`;

    return (
        <ContextRow icon={TreeStructureIcon} label={label}>
            <ul>
                {shown.map(({ durationMs, id, status, title }) => {
                    const name = title ?? t`Helper agent`;

                    return (
                        <li className="flex items-baseline gap-2 py-0.5" key={id}>
                            {/* Cut here, whole on hover; a screen reader gets all of it. The agent's words, in their own direction. */}
                            <span className="min-w-0 flex-1 truncate" dir="auto" title={name}>
                                {name}
                            </span>
                            <span className={cn("shrink-0 text-xs", status === "running" ? "text-primary-text" : "text-muted-foreground")}>
                                {stateOf(status, durationMs)}
                            </span>
                        </li>
                    );
                })}
            </ul>
            <More more={total - shown.length} />
        </ContextRow>
    );
};

const FinishedHelpers: FC<{ helpers: Helpers }> = ({ helpers }) => {
    const { i18n, t } = useLingui();
    const stateOf = useStateWords();
    const { done, failed, stopped, times, unfinished } = helpers;
    const total = done + failed + stopped + unfinished;
    const results = [
        ...(done > 0 ? [t({ message: plural(done, { one: "# done", other: "# done" }) })] : []),
        ...(failed > 0 ? [t({ message: plural(failed, { one: "# failed", other: "# failed" }) })] : []),
        ...(stopped > 0 ? [t({ message: plural(stopped, { one: "# stopped", other: "# stopped" }) })] : []),
        ...(unfinished > 0 ? [t({ message: plural(unfinished, { one: "# not finished", other: "# not finished" }) })] : []),
    ];
    const shown = times.slice(0, SHOWN_HELPERS);

    return (
        <ContextRow icon={TreeStructureIcon} label={t`Helper agents`}>
            <p>
                {t({ message: plural(total, { one: "# helper", other: "# helpers" }) })}
                {" · "}
                {new Intl.ListFormat(i18n.locale, { style: "narrow", type: "conjunction" }).format(results)}
            </p>
            {shown.length > 0 && (
                <>
                    <ul className="text-muted-foreground text-xs">
                        {shown.map(({ durationMs, result }, index) => (
                            // A finished helper has no name to key by; the list is replaced whole.
                            <li key={`${String(index)}:${result}:${String(durationMs)}`}>{stateOf(result, durationMs)}</li>
                        ))}
                    </ul>
                    <More more={times.length - shown.length} />
                </>
            )}
        </ContextRow>
    );
};

const isOpenStream = (status: string | undefined): boolean => status === "pending" || status === "streaming";

/**
 * The helpers of the running turn; with none to tell, the counts of the newest reply that had any. An agent that does not report its helpers has
 * neither, and then there is no row.
 */
const HelperAgentsRow: FC<{ liveStreamId?: string; reportsHelpers: boolean; threadId: string }> = ({ liveStreamId, reportsHelpers, threadId }) => {
    const crpc = useCRPC();
    const { messages } = useChatMessages();
    const unlockProof = useUnlockProof(threadId);
    // The key the running reply reads its body under, so the two share one answer. Asked only of an agent that tells of its helpers.
    const { data: body } = useQuery({
        ...crpc.chat.streaming.getStreamBody.queryOptions(
            reportsHelpers && liveStreamId ? { streamId: liveStreamId as Id<"persistentStreams">, ...(unlockProof && { unlockProof }) } : skipToken,
            { live: false },
        ),
        refetchInterval: (query) => (query.state.status === "error" || (query.state.data && !isOpenStream(query.state.data.status)) ? false : REFRESH_MS),
    });
    const running = isOpenStream(body?.status) ? body?.hostActivity?.helpers : undefined;

    if (running) {
        return <RunningHelpers helpers={running} />;
    }

    const saved = messages.findLast((message) => message.hostHelpers !== undefined)?.hostHelpers;

    return saved ? <FinishedHelpers helpers={saved} /> : null;
};

export default HelperAgentsRow;
