import type { Id } from "@neore/backend/dataModel";
import { onlineManager, skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

export type SkillFolder = "agents" | "claude" | "codex" | "cursor" | "gemini";

export interface ComputerSkill {
    description?: string;
    folder: SkillFolder;
    name: string;
    otherFiles?: number;
    path: string;
    reason?: string;
    sha256?: string;
    size?: number;
    status: "found" | "left_out" | "missing" | "read" | "refused" | "too_large";
    text?: string;
    title?: string;
}

export type CallFailure = "busy" | "denied" | "disconnected" | "expired" | "failed" | "gone" | "limited" | "offline" | "outdated" | "unknown" | "unreadable";

/** A refusal by its code (`devices/lib/settings-call.ts`): the backend's own (`data.code`) before the general one. */
const REFUSALS: Readonly<Record<string, CallFailure>> = {
    DEVICE_BUSY: "busy",
    DEVICE_OFFLINE: "offline",
    DEVICE_OUTDATED: "outdated",
    NOT_FOUND: "gone",
    OFFLINE_NOT_QUEUED: "disconnected",
    TOO_MANY_REQUESTS: "limited",
};

const failureOf = (error: unknown): CallFailure => {
    const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown } };

    return [data?.code, code].map((value) => (typeof value === "string" ? REFUSALS[value] : undefined)).find(Boolean) ?? "unknown";
};

const CHECK_MS = 2000;
/** The backend's deadline for a call (`DEVICE_CALL_DEADLINE_MS`) and a margin for the clocks: one still open past it has no answer coming. */
const DEADLINE_MS = 5 * 60_000 + 30_000;

/**
 * One question to one of the person's computers: which skills it has, or the text of some. The computer asks its owner every time, so the
 * answer can take minutes. It is asked for every two seconds, not subscribed to, so a connection that drops in between loses nothing.
 */
export const useComputerSkillsCall = (): {
    /** `id` is the call's own: the same answer read again has the same one. */
    answer: { id: string; skills: ComputerSkill[]; unlisted: number } | undefined;
    failure: CallFailure | undefined;
    reset: () => void;
    start: (deviceId: string, skills?: ReadonlyArray<Pick<ComputerSkill, "folder" | "name">>) => void;
    waiting: boolean;
} => {
    const crpc = useCRPC();
    const [asked, setAsked] = useState<{ callId: string; startedAt: number } | undefined>(undefined);
    const [refused, setRefused] = useState<CallFailure | undefined>(undefined);
    // Refused offline, never queued, paused or retried: none may reach the computer after the person left.
    const {
        isPending,
        mutate,
        reset: resetStart,
    } = useMutation(crpc.devices.computer_skills.startComputerSkillsCall.mutationOptions({ networkMode: "always", retry: 0 }, { onlineOnly: true }));
    const { data: call } = useQuery({
        ...crpc.devices.computer_skills.getComputerSkillsCall.queryOptions(asked ? { callId: asked.callId as Id<"deviceCalls"> } : skipToken, { live: false }),
        refetchInterval: ({ state: { data } }) => (data === undefined || data?.status === "pending" || data?.status === "claimed" ? CHECK_MS : false),
        retry: true,
        staleTime: 0,
    });
    const open = asked !== undefined && (call === undefined || call?.status === "pending" || call?.status === "claimed");
    // Judged when a check comes back, which is every few seconds while it is open.
    const overdue = open && call !== undefined && Date.now() > asked.startedAt + DEADLINE_MS;

    const callFailure = (): CallFailure | undefined => {
        if (asked === undefined || (open && !overdue)) {
            return undefined;
        }

        if (call === null || call === undefined || overdue) {
            return "expired";
        }

        if (call.status === "completed") {
            return undefined;
        }

        if (call.code === "ANSWER_UNREADABLE") {
            return "unreadable";
        }

        return call.status === "denied" || call.status === "expired" ? call.status : "failed";
    };

    return {
        answer: asked && call?.status === "completed" && call.skills ? { id: asked.callId, skills: call.skills, unlisted: call.unlisted ?? 0 } : undefined,
        failure: refused ?? callFailure(),
        reset: () => {
            resetStart();
            setAsked(undefined);
            setRefused(undefined);
        },
        start: (deviceId, skills) => {
            setAsked(undefined);
            setRefused(undefined);

            if (!onlineManager.isOnline()) {
                setRefused("disconnected");

                return;
            }

            mutate(
                {
                    deviceId: deviceId as Id<"devices">,
                    ...(skills && {
                        skills: skills.map(({ folder, name }) => {
                            return { folder, name };
                        }),
                    }),
                },
                {
                    onError: (error) => setRefused(failureOf(error)),
                    onSuccess: ({ callId }) => setAsked({ callId, startedAt: Date.now() }),
                },
            );
        },
        waiting: isPending || (open && !overdue),
    };
};
