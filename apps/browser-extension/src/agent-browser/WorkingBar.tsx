import { MonitorDotIcon } from "lucide-react";

import { showTab } from "./tab";

interface WorkingBarProps {
    onStop: () => void;
    /** The chat an agent works for. */
    thread: string;
}

const button =
    "rounded px-2 py-1 font-medium hover:bg-blue-100 focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:outline-none dark:hover:bg-blue-900";

/** Says that an agent uses the browser right now, and ends it. */
export function WorkingBar({ onStop, thread }: WorkingBarProps) {
    return (
        <div
            className="flex items-center gap-2 border-b border-blue-200 bg-blue-50 px-3 py-1.5 text-xs text-blue-900 dark:border-blue-900 dark:bg-blue-950 dark:text-blue-100"
            role="status"
        >
            <MonitorDotIcon aria-hidden="true" className="size-3.5 shrink-0" />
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
