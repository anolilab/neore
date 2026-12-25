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
import {
    addLeft,
    beginPairing,
    dropLeft,
    forgetAll,
    modeOf,
    onStateChanged,
    readLeft,
    readState,
    releaseUnused,
    savePairing,
    saveSite,
    setPaused,
} from "./store";
import { goBack, inPage, onWorking, openIn, pageOf, tellWorking } from "./tab";
import { TOOLS } from "./tools";

type DeviceId = Parameters<typeof lunora.mutation<typeof api.devices.functions.heartbeatDevice>>[1]["deviceId"];
type CallId = Parameters<typeof lunora.mutation<typeof api.devices.functions.claimDeviceCall>>[1]["callId"];

const questions = createQuestions();

/** Each window has a panel of its own: one of them works for agents, and the next takes over when it is closed. */
const PANEL_LOCK = "neore.agentBrowser.panel";

/** The newest calls whose end in the chat is looked for: far more than are made while one question is open. */
const WATCHED_CALLS = 30;

const platformOf = async (): Promise<"linux" | "macos" | "windows"> => {
    const { os } = await chrome.runtime.getPlatformInfo();

    if (os === "mac") {
        return "macos";
    }

    return os === "win" ? "windows" : "linux";
};

const NAMES = { linux: "Linux", macos: "macOS", windows: "Windows" } as const;

const revoke = async (deviceId: string): Promise<void> => {
    await lunora.mutation(api.devices.functions.revokeDevice, { deviceId: deviceId as DeviceId });
};

/** Pairs this browser with the account that is signed in here. */
export const switchOn = async (userId: string): Promise<void> => {
    // First of all: switching off from here on ends this try.
    const attempt = await beginPairing();
    const platform = await platformOf();
    const paired = await lunora.action(api.devices.own_browser.pairOwnBrowser, {
        name: `${IS_FIREFOX ? "Firefox" : "Chrome"} on ${NAMES[platform]}`,
        platform,
    });

    // Switched off, or on in another window, while the backend answered.
    if (!(await savePairing({ ...paired, userId }, attempt))) {
        await revoke(paired.deviceId);
    }
};

const REVOKE_MS = 5000;

/** Switches it off for good: the pairing goes here and on the backend, with every allowed site. Here first, and whatever the backend says. */
export const switchOff = async (): Promise<void> => {
    const pairing = await forgetAll();

    if (pairing !== undefined) {
        try {
            await Promise.race([
                revoke(pairing.deviceId),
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
    /** Another window's panel does the work and asks the questions. */
    isElsewhere: boolean;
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
    const [isHolder, setIsHolder] = useState(false);
    const [workingElsewhere, setWorkingElsewhere] = useState<string>();
    /** The calls taken and not answered yet, oldest first. */
    const [taken, setTaken] = useState<{ callId: string; thread: string }[]>([]);
    const question = useSyncExternalStore(questions.subscribe, questions.current);
    const agent = useRef<AgentBrowser>(undefined);
    const relay = useRef<ReturnType<typeof createDeviceRelay>>(undefined);
    const { isPending, userId } = session;

    useEffect(() => {
        const read = async () => {
            const next = await readState();

            // Stop in another window ends what runs here at once, before anything is drawn again.
            if (next.paused === true) {
                agent.current?.stop();
            }

            setState(next);
        };

        void read();

        return onStateChanged(() => {
            void read();
        });
    }, []);

    // Whose browser it is: signed out, or another account, and nothing of it stays.
    const pairing = state?.pairing;
    const isForeign = pairing !== undefined && !isPending && pairing.userId !== userId;

    const foreignId = isForeign ? pairing.deviceId : undefined;
    const foreignUser = isForeign ? pairing.userId : undefined;

    useEffect(() => {
        if (foreignId === undefined || foreignUser === undefined) {
            return;
        }

        void (async () => {
            // Its session is over, so the backend cannot be told now: it is, when its person signs in here again.
            await addLeft({ deviceId: foreignId, userId: foreignUser });
            await forgetAll(foreignId);
        })();
    }, [foreignId, foreignUser]);

    useEffect(() => {
        if (userId === undefined) {
            return;
        }

        void (async () => {
            const rows = await readLeft();

            for (const { deviceId, userId: owner } of rows) {
                if (owner !== userId) {
                    continue;
                }

                try {
                    await revoke(deviceId);
                } catch (error) {
                    // Not there any more is as good; anything else is tried again by the next panel.
                    if ((error as { code?: unknown }).code !== "NOT_FOUND") {
                        continue;
                    }
                }

                await dropLeft(deviceId);
            }
        })();
    }, [userId]);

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
        if (!isOn) {
            return undefined;
        }

        const left = new AbortController();
        const hold = async () => {
            setIsHolder(true);

            try {
                await tellWorking(undefined);
                // What the browser granted to a question of a panel that was closed before it was answered.
                await releaseUnused();
            } catch {
                // This panel keeps the work all the same: a lock given up here would let a second one take it.
            }

            await new Promise<void>((resolve) => {
                left.signal.addEventListener("abort", () => resolve());

                if (left.signal.aborted) {
                    resolve();
                }
            });
        };

        navigator.locks.request(PANEL_LOCK, { signal: left.signal }, hold).catch(() => {});

        return () => {
            left.abort();
            setIsHolder(false);
            // The other windows say so until then, also when Stop here ended the work.

            tellWorking(undefined).catch(() => {});
        };
    }, [isOn]);

    useEffect(() => {
        if (!isOn || !isHolder || deviceId === undefined || secret === undefined) {
            return undefined;
        }

        const own = { deviceId, secret };
        const id = deviceId as DeviceId;
        const claimId = crypto.randomUUID();
        const report = async (callId: string, phase: "prompting" | "running") => {
            const signed = await signedProgress(own, callId, phase, Date.now());

            const { accepted } = await lunora.mutation(api.devices.functions.reportDeviceCallProgress, {
                ...signed,
                callId: callId as CallId,
                deviceId: id,
            });

            return accepted;
        };
        const browser = createAgentBrowser(own, {
            ask: questions.ask,
            begin: async (callId) => {
                try {
                    return await report(callId, "running");
                } catch {
                    // Not known to be waited for is not waited for.
                    return false;
                }
            },
            goBack,
            inPage,
            modeOf,
            now: Date.now,
            openIn,
            pageOf,
            prompting: (callId) => {
                // Shown in the chat only: a lost one changes nothing.

                report(callId, "prompting").catch(() => {});
            },
            saveSite: async (host, mode) => {
                const isSaved = await saveSite(host, mode, deviceId);

                if (!isSaved) {
                    await releaseUnused();
                }

                return isSaved;
            },
        });

        agent.current = browser;
        relay.current = createDeviceRelay({
            claim: async ({ callId }) => {
                const { claimed } = await lunora.mutation(api.devices.functions.claimDeviceCall, { callId: callId as CallId, claimId, deviceId: id });

                return claimed;
            },
            complete: async ({ callId }, signed) => {
                await lunora.mutation(api.devices.functions.completeDeviceCall, { ...signed, callId: callId as CallId, claimId, deviceId: id });
            },
            execute: async ({ callId, envelope, signature }) => {
                const { threadId } = JSON.parse(envelope) as { threadId?: string };

                setTaken((calls) => [...calls, { callId, thread: threadId ?? callId }]);

                try {
                    return await browser.execute({ envelope, signature });
                } finally {
                    setTaken((calls) => calls.filter((call) => call.callId !== callId));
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
                    await forgetAll(deviceId);

                    return;
                }

                if (!hasListed) {
                    const signed = await signedManifest(own, TOOLS, Date.now());

                    await lunora.mutation(api.devices.functions.updateDeviceManifest, { ...signed, deviceId: id });
                    hasListed = true;
                }

                setIsPaired(true);
            } catch {
                // Offline or asked too often: the next beat tries again.
            }
        };

        void beat();

        const timer = setInterval(() => {
            void beat();
        }, DEVICE_HEARTBEAT_MS);

        return () => {
            isCurrent = false;
            clearInterval(timer);
            browser.stop();
            agent.current = undefined;
            relay.current = undefined;
            setIsPaired(false);
            setTaken([]);
        };
    }, [deviceId, isHolder, isOn, secret]);

    // Live: a call is here as soon as the agent makes it.
    const pending = useQuery(api.devices.functions.listPendingDeviceCalls, isPaired && deviceId !== undefined ? { deviceId: deviceId as DeviceId } : "skip");

    useEffect(() => {
        if (pending) {
            relay.current?.(pending);
        }
    }, [pending]);

    const working = taken[0]?.thread;

    useEffect(() => {
        if (isHolder) {
            // Shown in the other windows only.

            tellWorking(working).catch(() => {});
        }
    }, [isHolder, working]);

    useEffect(() => onWorking(setWorkingElsewhere), []);

    // Live too, while there is work: Stop in the chat ends a call there, and its question and its next step with it.
    const watched = useQuery(
        api.devices.functions.listDeviceCalls,
        isPaired && taken.length > 0 && deviceId !== undefined ? { deviceId: deviceId as DeviceId, limit: WATCHED_CALLS } : "skip",
    );

    useEffect(() => {
        const calls = watched ?? [];

        for (const call of calls) {
            if (call.status !== "claimed" && call.status !== "pending") {
                agent.current?.end(call._id);
            }
        }
    }, [watched]);

    const stop = useCallback(() => {
        // What runs ends now, whatever the storage does.
        agent.current?.stop();
        void setPaused(true);
    }, []);

    const isElsewhere = isOn && !isHolder;

    return { available, isElsewhere, question, state, stop, working: isElsewhere ? workingElsewhere : working };
};
