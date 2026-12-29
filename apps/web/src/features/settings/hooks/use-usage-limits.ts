import { useLingui } from "@lingui/react/macro";
import { formatDateTime, formatNumber } from "@neore/ui/utils/locale-format";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useCRPC } from "@/lib/lunora/crpc";
import { readAgentQuotas } from "@/lib/native/agent-quotas";
import { useNativeCapability } from "@/lib/native/use-native-capability";
import { referenceNow } from "@/lib/reference-time";

/** How often an open view reads its times again: a window that resets while it is shown goes back to empty. */
const REFRESH_MS = 60_000;

/** Daily limits run from midnight to midnight, UTC. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** One limit, in the words both views use. */
export interface LimitRow {
    /** What was counted: "12 of 20 used". */
    detail?: string;
    key: string;
    label: string;
    /** 0 to 1; absent when the source only says whether the limit is reached. */
    left?: number;
    /** "Resets 3:00 PM"; absent when nothing is used yet, or the agent did not say. */
    resets?: string;
    /** Epoch ms, with `resets`. */
    resetsAt?: number;
    /** The words in place of a share: for a limit that is reached, and for one without a share. */
    state?: string;
    /** How long the window is that `resetsAt` ends; absent when the agent did not say. */
    windowMs?: number;
}

export interface LimitGroup {
    /** The coding agent whose plan it is. */
    agent?: { key: string; label: string };
    id: string;
    note?: string;
    rows: LimitRow[];
    title: string;
}

/**
 * The limits of the signed-in person: the plans of their coding agents as each last reported it (desktop app only), today's allowance per
 * kind of message, and the credits the active organization gives. For Usage settings and the Limits tab of the usage page.
 */
export const useUsageLimits = () => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const crpc = useCRPC();
    const [now, setNow] = useState(referenceNow);
    const hasAgentQuotas = useNativeCapability("agent-quotas");
    const { data: organization } = useAuthActiveOrganization();
    const { data: session } = useAuthSession();

    useEffect(() => {
        const timer = setInterval(() => setNow(referenceNow()), REFRESH_MS);

        return () => clearInterval(timer);
    }, []);

    const limits = useQuery({ ...crpc.chat.functions.getMessageRateLimit.queryOptions({ now }, { live: false }), placeholderData: keepPreviousData });
    const creditsQuery = crpc.auth.billing.getMemberCredits.queryOptions({}, { live: false });
    // The server answers for the active organization, which the arguments do not name: another one's balance must not show under this name.
    const credits = useQuery({ ...creditsQuery, queryKey: [...creditsQuery.queryKey, organization?.id ?? null] });
    const agents = useQuery({
        enabled: hasAgentQuotas,
        queryFn: readAgentQuotas,
        // By account: what one person read here is not shown to the next one before the shell answers.
        queryKey: ["usage", "agent-quotas", session?.user.id ?? null],
        refetchInterval: REFRESH_MS,
        staleTime: 0,
    });

    const states = { exceeded: t`Limit reached`, ok: t`Within the limit`, warning: t`Almost reached` };
    const resetOf = (resetsAt: number | null | undefined): Pick<LimitRow, "resets" | "resetsAt"> => {
        if (resetsAt === undefined || resetsAt === null) {
            return {};
        }

        // The day is named only when it is not today.
        const isToday = new Date(resetsAt).toDateString() === new Date(now).toDateString();
        const at = formatDateTime(resetsAt, locale, isToday ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });

        return { resets: t`Resets ${at}`, resetsAt };
    };
    const countOf = (count: number, capacity: number): Pick<LimitRow, "detail" | "left" | "state"> => {
        const left = capacity > 0 ? Math.max(0, 1 - count / capacity) : 0;
        const used = formatNumber(count, locale);
        const total = formatNumber(capacity, locale);

        return { detail: t`${used} of ${total} used`, left, ...(left === 0 && { state: states.exceeded }) };
    };

    const agentGroups: LimitGroup[] = (agents.data ?? []).map((quota) => {
        const at = formatDateTime(quota.at, locale, { dateStyle: "medium", timeStyle: "short" });

        return {
            agent: { key: quota.agentKey, label: quota.agentLabel },
            id: quota.id,
            note: t`As the agent said on ${at}`,
            rows: quota.pools.flatMap((pool, poolIndex) =>
                pool.meters.map((meter, meterIndex): LimitRow => {
                    // The agent knows best when its limit is reached, whatever the share it rounds to.
                    const usedPercent = meter.status === "exceeded" ? 100 : meter.usedPercent;
                    const left = usedPercent === undefined ? undefined : 1 - usedPercent / 100;

                    return {
                        // A pool names its windows by label at most, which two can share; their order in one report is fixed.
                        key: `${String(poolIndex)}:${String(meterIndex)}`,
                        label: [pool.label, meter.label].filter((part) => part !== undefined).join(" · ") || t`Plan usage`,
                        left,
                        ...resetOf(meter.resetsAt),
                        ...(left === undefined && { state: states[meter.status ?? "ok"] }),
                        ...(left === 0 && { state: states.exceeded }),
                        windowMs: meter.windowMs,
                    };
                }),
            ),
            title: quota.place === undefined ? quota.agentLabel : t`${quota.agentLabel} on ${quota.place}`,
        };
    });
    const daily = limits.data
        ? [
              { ...limits.data.text, label: t`Text messages` },
              { ...limits.data.image, label: t`Images` },
              { ...limits.data.video, label: t`Videos` },
              { ...limits.data.audio, label: t`Audio` },
          ].filter((limit) => limit.capacity > 0)
        : [];
    const groups = [...agentGroups];

    if (daily.length > 0) {
        groups.push({
            id: "daily",
            note: t`Daily limits reset once a day, at midnight UTC.`,
            rows: daily.map(({ capacity, label, remaining, resetsAt }) => {
                return { ...countOf(capacity - remaining, capacity), ...resetOf(resetsAt), key: label, label, windowMs: DAY_MS };
            }),
            title: t`Daily limits`,
        });
    }

    // Without a record of its own a member is not charged, so there is no balance to show.
    if (organization && credits.data && (credits.data.usedCredits > 0 || credits.data.creditOverride !== null)) {
        const { effectiveCredits, resetAt, usedCredits } = credits.data;

        groups.push({
            id: "credits",
            rows: [{ ...countOf(usedCredits, effectiveCredits), ...resetOf(resetAt), key: "credits", label: t`Credits` }],
            title: t`Credits from ${organization.name}`,
        });
    }

    return {
        agentsFailed: agents.isError,
        creditsFailed: Boolean(organization) && credits.isError,
        failed: limits.isError,
        groups,
        hasAgentQuotas,
        /** An answer without any: a platform admin. A failed refetch keeps the last answer, and may not say this next to its error. */
        isUnlimited: limits.isSuccess && limits.data === null,
        noAgentReport: hasAgentQuotas && agents.data?.length === 0,
        now,
        /** A source has not answered yet: the agents are asked only in the desktop app, and credits belong to an organization. */
        pending: limits.isPending || agents.isLoading || (Boolean(organization) && credits.isPending),
    };
};
