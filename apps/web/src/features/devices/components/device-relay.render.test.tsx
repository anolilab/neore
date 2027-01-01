/**
 * The relay tells the person when a wrong clock makes the backend refuse a signed message, for the shell's progress
 * reports as for its manifests.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import DeviceRelay from "./device-relay";

const { bridge, flags, mutations, toastError } = vi.hoisted(() => {
    const clockSkew = Object.assign(new Error("Server English"), { data: { code: "DEVICE_CLOCK_SKEW", direction: "behind", minutes: 10 } });

    return {
        bridge: { keep: vi.fn(), progressListener: undefined as undefined | ((report: Record<string, unknown>) => void), settle: vi.fn() },
        flags: { isKeeping: false },
        mutations: {
            checkServers: vi.fn(async () => {
                return { kept: ["job-1"] };
            }),
            heartbeat: vi.fn(async () => {
                return { paired: true };
            }),
            reportJobEnd: vi.fn(async () => {
                return { settled: true };
            }),
            reportProgress: vi.fn(async (): Promise<never> => {
                throw clockSkew;
            }),
        },
        toastError: vi.fn(),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
});

vi.mock("@lingui/react/macro", () => {
    const i18n = { _: (message: string) => message };

    return {
        useLingui: () => {
            return { i18n };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { error: toastError } };
});

vi.mock("@/lib/native/device-bridge", () => {
    return {
        disconnectNativeHost: vi.fn(),
        getNativeDeviceLoad: vi.fn(async () => undefined),
        executeOnNativeDevice: vi.fn(),
        getNativeDeviceManifest: vi.fn(async () => undefined),
        getNativeShellServers: async () => [
            { id: "job-1", threadId: "t1" },
            { id: "job-2", threadId: "t2", wake: true },
        ],
        getNativeShellWakeReports: async () => [{ jobId: "job-3", payload: "{}", signature: "s" }],
        keepNativeShellServers: bridge.keep,
        settleNativeShellWakeReport: bridge.settle,
        getNativeDeviceStatus: vi.fn(async () => {
            return { deviceId: "d1", hosts: [] };
        }),
        // Like the real bridge, a listener is told once on subscribing.
        onNativeDeviceChanged: (listener: () => void) => {
            queueMicrotask(listener);

            return () => {};
        },
        onNativeDeviceProgress: (listener: (report: Record<string, unknown>) => void) => {
            bridge.progressListener = listener;

            return () => {};
        },
    };
});

vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagEnabled: (flag: string) => flag === "keep-agent-servers" && flags.isKeeping };
});

vi.mock("@/lib/lunora/crpc", () => {
    const options = (mutationFunction: unknown) => {
        return {
            mutationOptions: () => {
                return { mutationFn: mutationFunction };
            },
        };
    };
    const never = options(vi.fn(async () => null));

    return {
        useCRPC: () => {
            return {
                devices: {
                    functions: {
                        checkDeviceServers: options(mutations.checkServers),
                        claimDeviceCall: never,
                        completeDeviceCall: never,
                        heartbeatDevice: options(mutations.heartbeat),
                        listPendingDeviceCalls: {
                            queryOptions: () => {
                                return { queryFn: async () => [], queryKey: ["pending"] };
                            },
                        },
                        releaseDeviceCall: never,
                        reportDeviceCallProgress: options(mutations.reportProgress),
                        reportDeviceJobEnd: options(mutations.reportJobEnd),
                        updateDeviceManifest: never,
                    },
                },
            };
        },
    };
});

const show = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <DeviceRelay />
        </QueryClientProvider>,
    );

describe("<DeviceRelay>", () => {
    it("asks with a beat whether a waking command may go on, and about an agent's servers only with the flag on", async () => {
        const { unmount } = show();

        await waitFor(() => expect(mutations.checkServers).toHaveBeenCalled());
        expect(mutations.checkServers).toHaveBeenCalledWith({ deviceId: "d1", servers: [{ id: "job-2", threadId: "t2" }] }, expect.anything());
        unmount();

        flags.isKeeping = true;
        show();
        await waitFor(() =>
            expect(mutations.checkServers).toHaveBeenCalledWith(
                {
                    deviceId: "d1",
                    servers: [
                        { id: "job-1", threadId: "t1" },
                        { id: "job-2", threadId: "t2" },
                    ],
                },
                expect.anything(),
            ),
        );
        await waitFor(() => expect(bridge.keep).toHaveBeenCalledWith(["job-1"]));
        flags.isKeeping = false;
    });

    it("hands the backend a command's signed end, and settles only one it took", async () => {
        mutations.reportJobEnd.mockResolvedValueOnce({ settled: false });

        const { unmount } = show();

        await waitFor(() => expect(mutations.reportJobEnd).toHaveBeenCalledWith({ deviceId: "d1", payload: "{}", signature: "s" }, expect.anything()));
        expect(bridge.settle).not.toHaveBeenCalled();
        unmount();

        show();
        await waitFor(() => expect(bridge.settle).toHaveBeenCalledWith("job-3"));
    });

    it("shows the clock-skew notice when a progress report is refused for the computer's clock", async () => {
        show();

        await waitFor(() => expect(mutations.heartbeat).toHaveBeenCalled());
        await waitFor(() => expect(bridge.progressListener).toBeDefined());

        bridge.progressListener?.({ callId: "c1", deviceId: "d1", payload: "{}", signature: "s" });

        await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining("about 10 minutes behind"), { id: "device-clock-skew" }));
    });
});
