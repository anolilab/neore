import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { DeviceRelayPorts } from "@neore/client-runtime";
import { createDeviceRelay, DEVICE_HEARTBEAT_MS, viaDeviceFor } from "@neore/client-runtime";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";
import { useCRPC } from "@/lib/lunora/crpc";
import type { NativeDeviceStatus } from "@/lib/native/bridge";
import {
    disconnectNativeHost,
    executeOnNativeDevice,
    getNativeDeviceLoad,
    getNativeDeviceManifest,
    getNativeDeviceStatus,
    onNativeDeviceChanged,
    onNativeDeviceProgress,
    stopNativeShellJobs,
} from "@/lib/native/device-bridge";

import { DEVICE_PAIRED_EVENT } from "../lib/device-events";
import { KEEP_AGENT_SERVERS_FLAG, keepServers, reportCommandEnds } from "../lib/keep-servers";

const idsOf = (key: string): string[] => (key === "" ? [] : key.split(","));

/** The sentence for a refused clock, worded here from the error's data so it is translated; the backend's English is the fallback when the data is missing. */
const clockSkewText = (error: Error & { data?: { direction?: unknown; minutes?: unknown } }, i18n: I18n): string => {
    const { direction, minutes } = error.data ?? {};

    if (typeof minutes !== "number") {
        return error.message;
    }

    if (direction === "ahead") {
        return i18n._(
            msg`This computer's clock is about ${minutes} minutes ahead of the server's, so its signed messages are refused. Set the date and time to update automatically, then try again.`,
        );
    }

    if (direction === "behind") {
        return i18n._(
            msg`This computer's clock is about ${minutes} minutes behind the server's, so its signed messages are refused. Set the date and time to update automatically, then try again.`,
        );
    }

    return error.message;
};

/** A wrong clock is the one refusal cause a person can fix, so it is said; any other failure is ignored. */
const toastClockSkew = (error: unknown, i18n: I18n): void => {
    if ((error as { data?: { code?: unknown } } | null)?.data?.code === "DEVICE_CLOCK_SKEW") {
        toast.error(clockSkewText(error as Error, i18n), { id: "device-clock-skew" });
    }
};

/**
 * Mounted only inside the desktop shell, for a signed-in account, after first
 * paint (`lib/native/native-bridge.tsx`). While this computer is paired to the
 * signed-in account it acts for the computer AND for each server it holds and is
 * connected to (a device of its own on the backend, named with `viaDeviceId`):
 *
 * - beats every 30 s, so the backend offers its tools to the agent;
 * - sends the shell's signed tool list whenever it changes (a server's is signed
 *   with that server's own secret);
 * - relays every pending call to the shell and the signed result back, and the
 *   shell's signed progress reports (approval showing, running) in between, so
 *   the chat can say where the call is.
 *
 * Paired to another account (or revoked on the web), the heartbeat answers
 * `paired: false` and nothing else runs.
 */
const DeviceRelay: FC = () => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const { i18n } = useLingui();
    const [status, setStatus] = useState<NativeDeviceStatus | undefined>(undefined);
    const [paired, setPaired] = useState(false);
    const deviceId = status?.deviceId ?? undefined;
    // The servers to act for: connected ones only, so no call is claimed that the shell cannot reach.
    const hostIds = (status?.hosts ?? []).filter((host) => host.connected).map((host) => host.deviceId);
    const hostKey = hostIds.join(",");

    const heartbeat = useMutation(crpc.devices.functions.heartbeatDevice.mutationOptions());
    const updateManifest = useMutation(crpc.devices.functions.updateDeviceManifest.mutationOptions());
    const checkServers = useMutation(crpc.devices.functions.checkDeviceServers.mutationOptions());
    const reportJobEnd = useMutation(crpc.devices.functions.reportDeviceJobEnd.mutationOptions());
    const claim = useMutation(crpc.devices.functions.claimDeviceCall.mutationOptions());
    const complete = useMutation(crpc.devices.functions.completeDeviceCall.mutationOptions());
    const release = useMutation(crpc.devices.functions.releaseDeviceCall.mutationOptions());
    const reportProgress = useMutation(crpc.devices.functions.reportDeviceCallProgress.mutationOptions());

    // How long this computer's last heartbeat took to come back; the next one reports it. Cleared by a failed beat, so an old figure is never sent.
    const lastRoundTripMs = useRef<number | undefined>(undefined);

    // What the relay reads a claimed call's payload with, read at call time like the mutations.
    const reads = useRef({ crpc, queryClient });

    useEffect(() => {
        reads.current = { crpc, queryClient };
    }, [crpc, queryClient]);

    // The mutation functions, read at call time: the relay outlives renders.
    const mutations = useRef({
        checkServers: checkServers.mutateAsync,
        claim: claim.mutateAsync,
        complete: complete.mutateAsync,
        heartbeat: heartbeat.mutateAsync,
        release: release.mutateAsync,
        reportJobEnd: reportJobEnd.mutateAsync,
        reportProgress: reportProgress.mutateAsync,
        updateManifest: updateManifest.mutateAsync,
    });

    useEffect(() => {
        mutations.current = {
            checkServers: checkServers.mutateAsync,
            claim: claim.mutateAsync,
            complete: complete.mutateAsync,
            heartbeat: heartbeat.mutateAsync,
            release: release.mutateAsync,
            reportJobEnd: reportJobEnd.mutateAsync,
            reportProgress: reportProgress.mutateAsync,
            updateManifest: updateManifest.mutateAsync,
        };
    });

    // A server an agent started stays up between answers, for as long as the backend knows its chat.
    const isKeeping = useFeatureFlagEnabled(KEEP_AGENT_SERVERS_FLAG) === true;
    const keepsServers = useRef(isKeeping);

    useEffect(() => {
        keepsServers.current = isKeeping;
    }, [isKeeping]);

    // Which device this shell is paired as, and which servers it holds: now, after a pairing on the Devices page, and after the shell's own changes.
    useEffect(() => {
        const read = () => {
            void getNativeDeviceStatus().then(setStatus);
        };
        const stop = onNativeDeviceChanged(read);

        globalThis.addEventListener(DEVICE_PAIRED_EVENT, read);

        return () => {
            stop();
            globalThis.removeEventListener(DEVICE_PAIRED_EVENT, read);
        };
    }, []);

    useEffect(() => {
        if (deviceId === undefined) {
            setPaired(false);

            return undefined;
        }

        let cancelled = false;
        const via = (id: string) => viaDeviceFor(deviceId, id) as Id<"devices"> | undefined;
        const beat = () => {
            void (async () => {
                try {
                    // Only this computer measures itself; a server over SSH sends none.
                    const load = await getNativeDeviceLoad();
                    // Timed around the request alone, not the load read above; it goes with the next beat, which is the one that can carry it.
                    const sentAt = performance.now();
                    const result = await mutations.current.heartbeat({
                        deviceId: deviceId as Id<"devices">,
                        ...(load && { load }),
                        ...(lastRoundTripMs.current !== undefined && { rttMs: lastRoundTripMs.current }),
                    });

                    lastRoundTripMs.current = Math.round(performance.now() - sentAt);

                    if (!cancelled) {
                        setPaired(result.paired);

                        if (result.paired) {
                            await keepServers(
                                async (servers) => await mutations.current.checkServers({ deviceId: deviceId as Id<"devices">, servers }),
                                keepsServers.current,
                            );
                            await reportCommandEnds(async (ended) => await mutations.current.reportJobEnd({ deviceId: deviceId as Id<"devices">, ...ended }));
                        } else {
                            // Removed on the web: nothing can read or stop its commands any more.
                            await stopNativeShellJobs();
                        }
                    }
                } catch {
                    // Offline or rate-limited: the next beat tries again, with no round trip to report.
                    lastRoundTripMs.current = undefined;
                }
            })();

            for (const id of idsOf(hostKey)) {
                void (async () => {
                    try {
                        const result = await mutations.current.heartbeat({ deviceId: id as Id<"devices">, viaDeviceId: via(id) });

                        // Revoked on the web: stop beating for it. Removing it here is the local window's.
                        if (!result.paired) {
                            await disconnectNativeHost(id);
                        }
                    } catch {
                        // Offline or rate-limited: the next beat tries again.
                    }
                })();
            }
        };

        beat();

        const timer = setInterval(beat, DEVICE_HEARTBEAT_MS);

        globalThis.addEventListener("focus", beat);

        return () => {
            cancelled = true;
            clearInterval(timer);
            globalThis.removeEventListener("focus", beat);
        };
    }, [deviceId, hostKey]);

    // The signed tool lists: once paired, and whenever the shell's folders, servers or connections change.
    useEffect(() => {
        if (!paired || deviceId === undefined) {
            return undefined;
        }

        const send = async (id: string): Promise<void> => {
            const manifest = await getNativeDeviceManifest(id === deviceId ? undefined : id);

            if (manifest) {
                await mutations.current.updateManifest({
                    deviceId: id as Id<"devices">,
                    viaDeviceId: viaDeviceFor(deviceId, id) as Id<"devices"> | undefined,
                    ...manifest,
                });
            }
        };

        return onNativeDeviceChanged(() => {
            // A refused manifest leaves the previous tool set in place. A wrong clock is the one cause a person can fix, so it is said.
            for (const id of [deviceId, ...idsOf(hostKey)]) {
                send(id).catch((error: unknown) => toastClockSkew(error, i18n));
            }
        });
    }, [deviceId, hostKey, i18n, paired]);

    // The shell's signed "approval showing" / "running" reports, relayed as-is.
    useEffect(() => {
        if (!paired || deviceId === undefined) {
            return undefined;
        }

        return onNativeDeviceProgress(({ deviceId: reportedFor, ...report }) => {
            mutations.current
                .reportProgress({
                    ...report,
                    callId: report.callId as Id<"deviceCalls">,
                    deviceId: reportedFor as Id<"devices">,
                    viaDeviceId: viaDeviceFor(deviceId, reportedFor) as Id<"devices"> | undefined,
                })
                .catch((error: unknown) => toastClockSkew(error, i18n));
            // Display only: any other lost report leaves the chat saying "sent to the device".
        });
    }, [deviceId, i18n, paired]);

    // One relay per desktop; it remembers which calls it already took.
    const relay = useRef<ReturnType<typeof createDeviceRelay> | undefined>(undefined);

    useEffect(() => {
        if (deviceId === undefined) {
            relay.current = undefined;

            return;
        }

        // Each call names the device it is for; a server's is addressed with the desktop that holds it.
        const addressed = (call: { callId: string; deviceId: string }) => {
            return {
                callId: call.callId as Id<"deviceCalls">,
                deviceId: call.deviceId as Id<"devices">,
                viaDeviceId: viaDeviceFor(deviceId, call.deviceId) as Id<"devices"> | undefined,
            };
        };
        // This window's name for its claims. A retry after a lost answer carries it, so the backend knows the claim
        // it already holds is this window's own and answers it again; another window has another id.
        const windowId = crypto.randomUUID();
        const ports: DeviceRelayPorts = {
            claim: async (call) => {
                const result = await mutations.current.claim({ ...addressed(call), claimId: windowId });

                return result.claimed;
            },
            complete: async (call, result) => {
                await mutations.current.complete({ ...addressed(call), ...result, claimId: windowId });
            },
            execute: ({ envelope, signature }) => executeOnNativeDevice({ envelope, signature }),
            payload: async (call) => {
                // Held no longer than the read: the text is the person's own and is not kept in the query cache.
                const found = await reads.current.queryClient.fetchQuery({
                    ...reads.current.crpc.devices.functions.getClaimedDeviceCall.queryOptions({ ...addressed(call), claimId: windowId }, { live: false }),
                    gcTime: 0,
                    staleTime: 0,
                });

                return found ?? undefined;
            },
            release: async (call, reason) => {
                await mutations.current.release({ ...addressed(call), reason });
            },
        };

        relay.current = createDeviceRelay(ports);
    }, [deviceId]);

    // Live: a new call reaches this page as soon as the agent makes it.
    const { data: pending } = useQuery(
        crpc.devices.functions.listPendingDeviceCalls.queryOptions(
            paired && deviceId !== undefined ? { deviceId: deviceId as Id<"devices">, hostDeviceIds: hostIds as Id<"devices">[] } : skipToken,
        ),
    );

    useEffect(() => {
        if (pending) {
            relay.current?.(pending);
        }
    }, [pending]);

    return null;
};

export default DeviceRelay;
