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
    "w-fit rounded-full border border-border px-3.5 py-1.5 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50";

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
            <p className="text-muted-foreground text-xs">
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
            <p aria-live="polite" className="text-destructive text-xs">
                {error ?? ""}
            </p>
            {isOn && sites.length > 0 && (
                <ul aria-label="Sites agents may use" className="divide-border flex flex-col divide-y">
                    {sites.map(([host, mode]) => (
                        <li className="flex items-center gap-2 py-1.5" key={host}>
                            <span className="min-w-0 flex-1 text-xs break-all">{host}</span>
                            <select
                                aria-label={`Opening and reading ${host}`}
                                className="border-border bg-background focus-visible:ring-ring h-7 rounded-md border px-1 text-xs focus-visible:ring-2 focus-visible:outline-none"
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
                                className="hover:bg-accent focus-visible:ring-ring rounded px-2 py-1 text-xs focus-visible:ring-2 focus-visible:outline-none"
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
