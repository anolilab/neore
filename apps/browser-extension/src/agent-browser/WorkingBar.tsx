import { MonitorIcon } from "@phosphor-icons/react";

import { showTab } from "./tab";

interface WorkingBarProps {
    onStop: () => void;
    /** The chat an agent works for. */
    thread: string;
}

const button = "rounded px-2 py-1 font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/** Says that an agent uses the browser right now, and ends it. */
export function WorkingBar({ onStop, thread }: WorkingBarProps) {
    return (
        <div className="border-border bg-muted text-muted-foreground flex items-center gap-2 border-b px-3 py-1.5 text-xs" role="status">
            <MonitorIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">An agent is using a tab in this browser</span>
            <button
                className={button}
                onClick={() => {
                    void showTab(thread);
                }}
                type="button"
            >
                Show tab
            </button>
            <button className={button} onClick={onStop} type="button">
                Stop
            </button>
        </div>
    );
}
