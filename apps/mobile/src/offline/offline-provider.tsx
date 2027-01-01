import { addNetworkStateListener, getNetworkStateAsync } from "expo-network";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { AccessibilityInfo, AppState, Platform } from "react-native";

import { useAuth } from "../auth/auth-state";
import { sweepChatFiles } from "../chat/files/file-tools";
import { withChatFiles } from "../chat/files/with-chat-files";
import { bindLastThreadOwner } from "../chat/last-thread-store";
import { unsentKeeper } from "../chat/unsent-keeper";
import { subscribeToAppState } from "../chat/use-app-active";
import { withCatch } from "../lib/guarded";
import { getClient } from "../lib/lunora";
import { wakeConnections } from "../lib/wake-client";
import { sweepKeptRecordings } from "../voice/kept-recordings";
import type { ScopedCache } from "./cache";
import { canWrite, INITIAL_CONNECTIVITY, isOffline as isOfflineState, isReachable, reduceConnectivity } from "./connectivity";
import { getOfflineCache } from "./database";
import { OfflineContext } from "./offline-context";
import { settleQuietly } from "./quietly";
import { createReconnectRefresher, renewTokenThenRefresh } from "./reconnect";
import { ResumeContext } from "./resume-tick";
import type { ReturnSignal } from "./return-signal";
import { createNetworkChangeFilter, createReturnSignal } from "./return-signal";

/** While offline for a reason the device cannot report (a server that does not answer), read again this often. */
const RETRY_MS = 15_000;

const nextTick = (tick: number): number => tick + 1;

/**
 * Tracks whether the app is offline (no network, the live socket down, or the last read failing on the network),
 * binds the cache to the signed-in account and empties it on sign-out. Everything it exposes is for reading:
 * coming back online moves `refreshTick` and nothing else.
 */
export const OfflineProvider = ({ children }: { children: ReactNode }) => {
    const { hasToken, isConfirming, retryToken, status, user } = useAuth();
    const [connectivity, dispatch] = useReducer(reduceConnectivity, INITIAL_CONNECTIVITY);
    const [refreshTick, setRefreshTick] = useState(0);
    // Moves once per return to the front or network change; the screens on top read it (`useResumeTick`).
    const [resumeTick, setResumeTick] = useState(0);
    const [bound, setBound] = useState<{ cache: ScopedCache; userId: string } | undefined>();
    const userId = user?.id;
    const isOffline = isOfflineState(connectivity);
    const isChecking = !isOffline && !canWrite(connectivity);
    const wasOffline = useRef(false);
    const returnSignal = useRef<ReturnSignal | undefined>(undefined);
    // What the return signal asks when it fires: read in a timer, so it cannot be a closure of one render.
    const asked = useRef({ isOffline: false, isSignedIn: false });
    // Coming back online reads again, and mints a token first if the one held may have lapsed or was never fetched.
    const refresher = useRef(
        createReconnectRefresher(
            renewTokenThenRefresh({
                refresh: () => setRefreshTick(nextTick),
                renewToken: retryToken,
            }),
        ),
    );

    useEffect(() => {
        // The first read can settle after the listener has reported a newer state; only the listener is current then.
        let isSettled = false;
        const networkChange = createNetworkChangeFilter();
        const subscription = addNetworkStateListener((state) => {
            isSettled = true;
            dispatch({ network: isReachable(state), type: "network" });

            if (networkChange.changed(state) && isReachable(state)) {
                returnSignal.current?.networkChanged();
            }
        });
        const initial = async () => {
            try {
                const state = await getNetworkStateAsync();

                networkChange.seed(state);

                if (!isSettled) {
                    dispatch({ network: isReachable(state), type: "network" });
                }
            } catch {
                // Unknown stays "not known to be offline"; a failed read will say otherwise.
            }
        };

        initial();

        const unsubscribe = getClient().onConnectionStatus((socket) => dispatch({ socket, type: "socket" }));

        return () => {
            isSettled = true;
            subscription.remove();
            unsubscribe();
        };
    }, []);

    useEffect(() => {
        const signal = createReturnSignal({
            appState: { current: () => AppState.currentState, subscribe: subscribeToAppState },
            isSignedIn: () => asked.current.isSignedIn,
            raise: () => setResumeTick(nextTick),
            shouldRead: () => !asked.current.isOffline,
            wake: () => wakeConnections(getClient()),
        });

        returnSignal.current = signal;

        return () => {
            returnSignal.current = undefined;
            signal.stop();
        };
    }, []);

    // Signed in with no token: the server could not be reached to mint one, which is offline whatever the device says.
    // A start still confirming the stored user has not failed yet, so it shows no offline banner.
    // It has no token to write with either, so its write controls wait as they do while a connection is checked.
    const isTokenMissing = status === "signed-in" && !hasToken && !isConfirming;
    const isTokenPending = status === "signed-in" && !hasToken && isConfirming;

    useEffect(() => {
        dispatch({ missing: isTokenMissing, pending: isTokenPending, type: "token" });
    }, [isTokenMissing, isTokenPending]);

    useEffect(() => {
        asked.current = { isOffline, isSignedIn: status === "signed-in" && hasToken };
    }, [hasToken, isOffline, status]);

    useEffect(() => {
        refresher.current.update(isOffline);

        // One announcement per change, from here and not from each screen's banner: the stack keeps several screens mounted.
        // iOS ignores live-region props, so this is what a VoiceOver user hears; Android reads the banner's live region.
        if (wasOffline.current !== isOffline) {
            wasOffline.current = isOffline;

            if (Platform.OS === "ios") {
                AccessibilityInfo.announceForAccessibility(isOffline ? "You are offline. Showing saved data." : "Back online.");
            }
        }
    }, [isOffline]);

    useEffect(() => {
        if (!isOffline || connectivity.network === false) {
            return undefined;
        }

        const timer = setInterval(setRefreshTick, RETRY_MS, nextTick);

        return () => clearInterval(timer);
    }, [connectivity.network, isOffline]);

    useEffect(() => {
        const offlineCache = getOfflineCache();
        let isCancelled = false;
        let stopKeeping: (() => void) | undefined;

        sweepChatFiles();
        settleQuietly(sweepKeptRecordings);

        const open = async (owner: string) => {
            // Like the cache, the saved chat to reopen accepts saves from this account only.
            bindLastThreadOwner(owner);
            await offlineCache.bindOwner(owner);

            return withChatFiles(offlineCache.forOwner(owner));
        };
        const update = async () => {
            if (status === "signed-out") {
                await offlineCache.clear();
            } else if (status === "signed-in" && userId !== undefined) {
                const opening = open(userId);
                // Bound before the cache is open: a send made meanwhile waits for it, and a sign-out stops the read of what an earlier run left.
                const keeper = unsentKeeper.bind(opening);

                stopKeeping = keeper.stop;

                const cache = await opening;

                // Before any screen reads the cache: a draft whose words are a message that did not go out is not restored beside it.
                await keeper.started;

                if (!isCancelled) {
                    setBound({ cache, userId });
                }
            }
        };
        // `withCatch`, not a `try` around `update`: the React Compiler skips a component whose `try` holds a condition.
        const run = async () => {
            await withCatch(update, (error: unknown) => {
                // eslint-disable-next-line no-console -- no logger in the app; the app carries on without a cache, but not silently
                console.warn("Could not update the offline cache.", error);
            });
        };

        run();

        return () => {
            isCancelled = true;
            stopKeeping?.();
        };
    }, [status, userId]);

    const reportRead = useCallback((outcome: "failed" | "succeeded") => {
        dispatch({ type: outcome === "failed" ? "request-failed" : "request-succeeded" });
    }, []);

    const cache = status === "signed-in" && bound !== undefined && bound.userId === userId ? bound.cache : undefined;
    const value = useMemo(() => {
        return { cache, isChecking, isOffline, refreshTick, reportRead };
    }, [cache, isChecking, isOffline, refreshTick, reportRead]);

    return (
        <OfflineContext value={value}>
            <ResumeContext value={resumeTick}>{children}</ResumeContext>
        </OfflineContext>
    );
};
