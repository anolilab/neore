import type { AgentSignInRefusalCode } from "@neore/client-runtime";
import { agentSignInRefusalCode } from "@neore/client-runtime";
import { useCallback, useEffect, useRef, useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { useIsAppActive } from "@/chat/use-app-active";
import { withCatch } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { useOffline } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import type { AgentAuth } from "./api";
import { cancelSignIn, checkAgent, readAgentAuth, signOutAgent, startSignIn } from "./api";

/** How often a computer's agents are read, and how often while a sign-in runs (the person is waiting on the page's link). */
const IDLE_MS = 15_000;
const RUNNING_MS = 2000;
/** After Check or Sign out nothing is "running", but the computer answers a moment later: read at the quick rate this long. */
const AFTER_WRITE_MS = 30_000;

/** What a failed call says: a code the backend gave, or nothing known. */
export type SignInFailure = AgentSignInRefusalCode | "failed";

export interface AgentAuthState {
    actions: {
        cancel: (agentKey: string) => void;
        check: (agentKey: string) => void;
        signOut: (agentKey: string) => void;
        start: (agentKey: string, methodId: string) => void;
    };
    busy: boolean;
    /** `undefined` until the first answer; `null` for a device that signs nothing in. Held in this screen's state only, never saved. */
    data: AgentAuth | null | undefined;
    failure: SignInFailure | undefined;
    hasFailedRead: boolean;
}

/** Follows one computer's agents by reading them (no live subscription: the link and the agent's words must not outlive the screen). */
export const useAgentAuth = (deviceId: string): AgentAuthState => {
    const { hasToken, status } = useAuth();
    const isAppActive = useIsAppActive();
    const { refreshTick, reportRead } = useOffline();
    const [data, setData] = useState<AgentAuth | null>();
    const [hasFailedRead, setHasFailedRead] = useState(false);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<SignInFailure>();
    const [readAgain, setReadAgain] = useState(0);
    const isMounted = useRef(true);
    const isBusy = useRef(false);
    const quickUntil = useRef(0);
    const canRead = status === "signed-in" && hasToken && isAppActive;
    const isRunning = data?.attempts.some((attempt) => attempt.state === "starting" || attempt.state === "waiting") ?? false;

    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;
        };
    }, []);

    useEffect(() => {
        if (!canRead) {
            return undefined;
        }

        let isActive = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const read = async () => {
            const answer = await withCatch(
                async () => { return { value: await readAgentAuth(getClient(), deviceId) }; },
                () => undefined,
            );

            if (!isActive) {
                return;
            }

            setHasFailedRead(answer === undefined);

            if (answer !== undefined) {
                setData(answer.value);
                reportRead("succeeded");
            }

            timer = setTimeout(read, isRunning || Date.now() < quickUntil.current ? RUNNING_MS : IDLE_MS);
        };

        read();

        return () => {
            isActive = false;
            clearTimeout(timer);
        };
    }, [canRead, deviceId, isRunning, readAgain, refreshTick, reportRead]);

    // One call at a time, as the web holds every button while one is in flight.
    const run = useCallback(async (call: () => Promise<void>) => {
        if (isBusy.current) {
            return;
        }

        isBusy.current = true;
        quickUntil.current = Date.now() + AFTER_WRITE_MS;
        setBusy(true);
        setFailure(undefined);

        const error = await withCatch(
            async () => {
                await call();

                return undefined;
            },
            (caught) => { return { caught }; },
        );

        isBusy.current = false;

        if (isMounted.current) {
            setBusy(false);
            setFailure(error === undefined ? undefined : agentSignInRefusalCode(error.caught) ?? "failed");
            setReadAgain((value) => value + 1);
        }
    }, []);

    return {
        actions: {
            cancel: (agentKey) => settleQuietly(run(async () => await cancelSignIn(getClient(), deviceId, agentKey))),
            check: (agentKey) => settleQuietly(run(async () => await checkAgent(getClient(), deviceId, agentKey))),
            signOut: (agentKey) => settleQuietly(run(async () => await signOutAgent(getClient(), deviceId, agentKey))),
            start: (agentKey, methodId) => settleQuietly(run(async () => await startSignIn(getClient(), deviceId, agentKey, methodId))),
        },
        busy,
        data,
        failure,
        hasFailedRead,
    };
};
