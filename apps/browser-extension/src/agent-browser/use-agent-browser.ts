/**
 * This panel's work for agents in the person's browser (`docs/agents/extension-agent-browser.md`): while the panel is open and the browser is switched on,
 * it says so to the backend every half minute, takes the calls made for this browser and sends the signed answers back. Closed, it is offline.
 */
import { useQuery } from "@lunora/react";
import { api } from "@neore/backend/api";
import { createDeviceRelay, DEVICE_HEARTBEAT_MS } from "@neore/client-runtime";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { lunora } from "@/lib/lunora-client";
import { IS_FIREFOX } from "@/lib/target";

import type { AgentBrowser } from "./agent";
import { createAgentBrowser, signedManifest, signedProgress } from "./agent";
import type { OpenQuestion } from "./questions";
import { createQuestions } from "./questions";
import type { AgentBrowserState } from "./store";
import { forgetAll, modeOf, onStateChanged, readState, savePairing, saveSite, setPaused } from "./store";
import { goBack, inPage, openIn, pageOf } from "./tab";
import { TOOLS } from "./tools";

type DeviceId = Parameters<typeof lunora.mutation<typeof api.devices.functions.heartbeatDevice>>[1]["deviceId"];
type CallId = Parameters<typeof lunora.mutation<typeof api.devices.functions.claimDeviceCall>>[1]["callId"];

const questions = createQuestions();

const platformOf = async (): Promise<"linux" | "macos" | "windows"> => {
    const { os } = await chrome.runtime.getPlatformInfo();

    if (os === "mac") {
        return "macos";
    }

    return os === "win" ? "windows" : "linux";
};

const NAMES = { linux: "Linux", macos: "macOS", windows: "Windows" } as const;

/** Pairs this browser with the account that is signed in here. */
export const switchOn = async (userId: string): Promise<void> => {
    const platform = await platformOf();
    const paired = await lunora.action(api.devices.own_browser.pairOwnBrowser, {
        name: `${IS_FIREFOX ? "Firefox" : "Chrome"} on ${NAMES[platform]}`,
        platform,
    });

    await savePairing({ ...paired, userId });
};

const REVOKE_MS = 5000;

/** Switches it off for good: the pairing goes here and on the backend, with every allowed site. Here first, and whatever the backend says. */
export const switchOff = async (): Promise<void> => {
    const { pairing } = await readState();

    await forgetAll();

    if (pairing !== undefined) {
        try {
            await Promise.race([
                lunora.mutation(api.devices.functions.revokeDevice, { deviceId: pairing.deviceId as DeviceId }),
                new Promise((resolve) => {
                    setTimeout(resolve, REVOKE_MS);
                }),
            ]);
        } catch {
            // The row stays, offline and without a secret anybody holds; the person can remove it under Devices.
        }
    }
};

export interface AgentBrowserView {
    /** Whether the person may have it at all; undefined until the backend said. */
    available: boolean | undefined;
    question: OpenQuestion | undefined;
    state: AgentBrowserState | undefined;
    /** Ends what runs and pauses the browser until it is resumed. */
    stop: () => void;
    /** The chat an agent works for right now. */
    working: string | undefined;
}

export const answerQuestion = questions.answer;

export const useAgentBrowser = (session: { isPending: boolean; userId: string | undefined }): AgentBrowserView => {
    const [state, setState] = useState<AgentBrowserState>();
    const [available, setAvailable] = useState<boolean>();
    const [isPaired, setIsPaired] = useState(false);
    const [working, setWorking] = useState<string>();
    const question = useSyncExternalStore(questions.subscribe, questions.current);
    const agent = useRef<AgentBrowser>(undefined);
    const relay = useRef<ReturnType<typeof createDeviceRelay>>(undefined);
    const { isPending, userId } = session;

    useEffect(() => {
        const read = () => {
            void readState().then(setState);
        };

        read();

        return onStateChanged(read);
    }, []);

    // Whose browser it is: signed out, or another account, and nothing of it stays.
    const pairing = state?.pairing;
    const isForeign = pairing !== undefined && !isPending && pairing.userId !== userId;

    useEffect(() => {
        if (isForeign) {
            void forgetAll();
        }
    }, [isForeign]);

    useEffect(() => {
        setAvailable(undefined);

        if (userId === undefined) {
            return undefined;
        }

        let isCurrent = true;

        const ask = async () => {
            try {
                const answer = await lunora.action(api.devices.own_browser.getOwnBrowserAccess, {});

                if (isCurrent) {
                    setAvailable(answer.available);
                }
            } catch {
                // Not known is not available; the next panel asks again.
                if (isCurrent) {
                    setAvailable(false);
                }
            }
        };

        void ask();

        return () => {
            isCurrent = false;
        };
    }, [userId]);

    const isOn = pairing !== undefined && !isForeign && available === true && state?.paused !== true;
    const deviceId = pairing?.deviceId;
    const secret = pairing?.secret;

    useEffect(() => {
        if (!isOn || deviceId === undefined || secret === undefined) {
            return undefined;
        }

        const own = { deviceId, secret };
        const id = deviceId as DeviceId;
        const claimId = crypto.randomUUID();
        const report = async (callId: string, phase: "prompting" | "running") => {
            const signed = await signedProgress(own, callId, phase, Date.now());

            await lunora.mutation(api.devices.functions.reportDeviceCallProgress, { ...signed, callId: callId as CallId, deviceId: id });
        };
        const browser = createAgentBrowser(own, {
            ask: questions.ask,
            goBack,
            inPage,
            modeOf,
            now: Date.now,
            openIn,
            pageOf,
            progress: (callId, phase) => {
                // Shown in the chat only: a lost one changes nothing.
                // eslint-disable-next-line unicorn/prefer-await -- nothing waits for it
                report(callId, phase).catch(() => {});
            },
            saveSite,
        });

        agent.current = browser;
        relay.current = createDeviceRelay({
            claim: async ({ callId }) =>
                (await lunora.mutation(api.devices.functions.claimDeviceCall, { callId: callId as CallId, claimId, deviceId: id })).claimed,
            complete: async ({ callId }, signed) => {
                await lunora.mutation(api.devices.functions.completeDeviceCall, { ...signed, callId: callId as CallId, claimId, deviceId: id });
            },
            execute: async ({ callId, envelope, signature }) => {
                setWorking((JSON.parse(envelope) as { threadId?: string }).threadId ?? callId);

                try {
                    return await browser.execute({ envelope, signature });
                } finally {
                    setWorking(undefined);
                }
            },
            // Only a call with the account's guidance is listed without its envelope, and no browser gets one.
            payload: async () => undefined,
            release: async ({ callId }, reason) => {
                await lunora.mutation(api.devices.functions.releaseDeviceCall, { callId: callId as CallId, deviceId: id, reason });
            },
        });

        let hasListed = false;
        let isCurrent = true;
        const beat = async () => {
            try {
                const { paired } = await lunora.mutation(api.devices.functions.heartbeatDevice, { deviceId: id });

                if (!isCurrent) {
                    return;
                }

                // Removed under Devices on the web.
                if (!paired) {
                    await forgetAll();

                    return;
                }

                if (!hasListed) {
                    await lunora.mutation(api.devices.functions.updateDeviceManifest, { ...(await signedManifest(own, TOOLS, Date.now())), deviceId: id });
                    hasListed = true;
                }

                setIsPaired(true);
            } catch {
                // Offline or asked too often: the next beat tries again.
            }
        };

        void beat();

        const timer = setInterval(() => void beat(), DEVICE_HEARTBEAT_MS);

        return () => {
            isCurrent = false;
            clearInterval(timer);
            browser.stop();
            agent.current = undefined;
            relay.current = undefined;
            setIsPaired(false);
        };
    }, [deviceId, isOn, secret]);

    // Live: a call is here as soon as the agent makes it.
    const pending = useQuery(api.devices.functions.listPendingDeviceCalls, isPaired && deviceId !== undefined ? { deviceId: deviceId as DeviceId } : "skip");

    useEffect(() => {
        if (pending) {
            relay.current?.(pending);
        }
    }, [pending]);

    const stop = useCallback(() => {
        // What runs ends now, whatever the storage does.
        agent.current?.stop();
        void setPaused(true);
    }, []);

    return { available, question, state, stop, working };
};
