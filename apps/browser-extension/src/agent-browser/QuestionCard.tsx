import { GlobeIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import type { Answer } from "./agent";
import type { OpenQuestion } from "./questions";
import { SETTLE_MS } from "./questions";

interface QuestionCardProps {
    onAnswer: (id: string, answer: Answer) => void;
    open: OpenQuestion;
}

const button = "rounded-md px-3 py-1.5 text-sm font-medium focus-visible:ring-2 focus-visible:ring-gray-400 focus-visible:outline-none disabled:opacity-50";

/**
 * What an agent wants to do in the person's browser, in words made here from the page (`agent.ts`). Over everything else in the panel until it is answered,
 * runs out or is stopped. Nothing in it comes from the page but the quoted names.
 */
export function QuestionCard({ onAnswer, open }: QuestionCardProps) {
    const { question } = open;
    const { agent, allowSite, chat, host, id, lines, tainted } = question;
    const titleId = useId();
    const linesId = useId();
    const readId = useId();
    const dialog = useRef<HTMLDialogElement>(null);
    const [isReady, setIsReady] = useState(false);
    const [mayRead, setMayRead] = useState(false);
    const [isRefused, setIsRefused] = useState(false);

    useEffect(() => {
        dialog.current?.showModal();

        const timer = setTimeout(() => setIsReady(true), SETTLE_MS);

        return () => clearTimeout(timer);
    }, []);

    const allow = () => {
        const mode = mayRead ? ("read" as const) : ("ask" as const);

        if (allowSite === undefined) {
            onAnswer(id, { allowed: true });

            return;
        }

        // The browser asks for the site itself, and only in the click that wants it: nothing may be awaited before this.
        const answered = chrome.permissions.request({ origins: [allowSite.origin] });

        void (async () => {
            if (await answered) {
                onAnswer(id, { allowed: true, mode });
            } else {
                setIsRefused(true);
            }
        })();
    };

    return (
        <dialog
            aria-describedby={linesId}
            aria-labelledby={titleId}
            className="m-auto w-[calc(100%-1.5rem)] max-w-md rounded-xl border border-gray-200 bg-white p-4 text-gray-900 shadow-xl backdrop:bg-black/40 dark:border-gray-800 dark:bg-gray-950 dark:text-gray-50"
            // Escape is no answer to be given by accident: it declines like the button.
            onCancel={(event) => {
                event.preventDefault();
                onAnswer(id, { allowed: false, reason: "denied" });
            }}
            ref={dialog}
        >
            <h2 className="text-sm font-semibold text-balance" id={titleId}>
                {allowSite === undefined ? `${agent} wants to use ${host}` : `Let ${agent} use ${host}?`}
            </h2>
            {chat !== "" && <p className="mt-0.5 truncate text-xs text-gray-500 dark:text-gray-400">{`Chat: ${chat}`}</p>}
            <div className="mt-3 flex items-center gap-1.5 text-xs font-medium">
                <GlobeIcon aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="break-all">{`On ${host}, signed in as you`}</span>
            </div>
            <ol
                className="mt-2 max-h-[40vh] list-decimal space-y-1 overflow-y-auto rounded-lg bg-gray-100 py-2 pr-3 pl-7 text-sm dark:bg-gray-900"
                id={linesId}
            >
                {lines.map((line, index) => (
                    // eslint-disable-next-line react/no-array-index-key -- the lines of one question never change, and two can be alike
                    <li className="break-words whitespace-pre-wrap" key={index}>
                        {line}
                    </li>
                ))}
            </ol>
            {tainted && (
                <p className="mt-3 flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300">
                    <TriangleAlertIcon aria-hidden="true" className="mt-px size-3.5 shrink-0" />
                    This chat has read text you did not write, which can steer the agent. Check each step.
                </p>
            )}
            {allowSite !== undefined && (
                <>
                    <p className="mt-3 text-xs text-gray-600 dark:text-gray-300">
                        Your browser asks once more for this site. What the agent reads there goes into the chat and to its model. Anything it does there asks
                        you each time.
                    </p>
                    <label className="mt-2 flex items-start gap-2 text-sm" htmlFor={readId}>
                        <input checked={mayRead} className="mt-0.5" id={readId} onChange={(event) => setMayRead(event.target.checked)} type="checkbox" />
                        <span>Let agents open and read this site without asking, while a chat holds only my own words</span>
                    </label>
                </>
            )}
            <p aria-live="polite" className="mt-2 min-h-4 text-xs text-red-600 dark:text-red-400">
                {isRefused ? "The browser did not get your permission for this site, so nothing was opened." : ""}
            </p>
            <div className="mt-2 flex justify-end gap-2">
                <button
                    autoFocus
                    className={`${button} border border-gray-200 hover:bg-gray-100 dark:border-gray-700 dark:hover:bg-gray-800`}
                    onClick={() => onAnswer(id, { allowed: false, reason: "denied" })}
                    type="button"
                >
                    Don’t allow
                </button>
                <button
                    className={`${button} bg-gray-900 text-white hover:bg-gray-700 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-300`}
                    disabled={!isReady}
                    onClick={allow}
                    type="button"
                >
                    {allowSite === undefined ? "Allow once" : "Allow site"}
                </button>
            </div>
        </dialog>
    );
}
