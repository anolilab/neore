import { useId, useState } from "react";

import type { AgentBrowserState, SiteMode } from "./store";
import { removeSite, saveSite, setPaused } from "./store";
import { switchOff, switchOn } from "./use-agent-browser";

interface AgentBrowserSectionProps {
    isElsewhere: boolean;
    state: AgentBrowserState;
    titleClass: string;
    userId: string;
}

const button =
    "w-fit rounded-md border border-gray-200 px-3 py-1.5 hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-gray-400 focus-visible:outline-none disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800";

/** The person's own switch for agents in this browser, and the sites they allowed. */
export function AgentBrowserSection({ isElsewhere, state, titleClass, userId }: AgentBrowserSectionProps) {
    const titleId = useId();
    const [isBusy, setIsBusy] = useState(false);
    const [error, setError] = useState<string>();
    const isOn = state.pairing !== undefined;
    const sites = Object.entries(state.sites).toSorted(([left], [right]) => left.localeCompare(right));

    const run = async (work: () => Promise<unknown>) => {
        setIsBusy(true);
        setError(undefined);

        try {
            await work();
        } catch (error_) {
            setError(error_ instanceof Error && error_.message !== "" ? error_.message : "That did not work. Try again.");
        } finally {
            setIsBusy(false);
        }
    };

    return (
        <section aria-labelledby={titleId} className="flex flex-col gap-2">
            <h2 className={titleClass} id={titleId}>
                Agents in this browser
            </h2>
            <p className="text-xs text-gray-600 dark:text-gray-300">
                Agents in your own chats can open a tab of their own here and use a site you are signed in to, one site at a time and only while this panel is
                open. You allow each site, and each thing they do there. Neore, sign-in pages and password managers are never open to them.
            </p>
            {isOn && state.paused === true && <p className="text-xs font-medium">Stopped. Agents cannot use this browser until you resume it.</p>}
            {isElsewhere && <p className="text-xs font-medium">The Neore panel of another window works for agents and asks you there.</p>}
            <div className="flex flex-wrap gap-2">
                {isOn && state.paused === true && (
                    <button
                        className={button}
                        disabled={isBusy}
                        onClick={() => {
                            void run(async () => await setPaused(false));
                        }}
                        type="button"
                    >
                        Resume
                    </button>
                )}
                <button
                    className={button}
                    disabled={isBusy}
                    onClick={() => {
                        void run(async () => await (isOn ? switchOff() : switchOn(userId)));
                    }}
                    type="button"
                >
                    {isOn ? "Switch off and forget all sites" : "Switch on"}
                </button>
            </div>
            <p aria-live="polite" className="text-xs text-red-600 dark:text-red-400">
                {error ?? ""}
            </p>
            {isOn && sites.length > 0 && (
                <ul aria-label="Sites agents may use" className="flex flex-col divide-y divide-gray-200 dark:divide-gray-800">
                    {sites.map(([host, mode]) => (
                        <li className="flex items-center gap-2 py-1.5" key={host}>
                            <span className="min-w-0 flex-1 text-xs break-all">{host}</span>
                            <select
                                aria-label={`Opening and reading ${host}`}
                                className="h-7 rounded-md border border-gray-200 bg-white px-1 text-xs focus-visible:ring-2 focus-visible:ring-gray-400 focus-visible:outline-none dark:border-gray-700 dark:bg-gray-900"
                                onChange={(event) => {
                                    void run(async () => await saveSite(host, event.target.value as SiteMode, state.pairing?.deviceId ?? ""));
                                }}
                                value={mode}
                            >
                                <option value="ask">Ask to read</option>
                                <option value="read">Read without asking</option>
                            </select>
                            <button
                                aria-label={`Remove ${host}`}
                                className="rounded px-2 py-1 text-xs hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-gray-400 focus-visible:outline-none dark:hover:bg-gray-800"
                                onClick={() => {
                                    void run(async () => await removeSite(host));
                                }}
                                type="button"
                            >
                                Remove
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}
