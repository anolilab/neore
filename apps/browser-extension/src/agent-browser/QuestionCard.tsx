import { GlobeIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import type { Answer } from "./agent";
import type { OpenQuestion } from "./questions";
import { SETTLE_MS } from "./questions";
import { releaseUnused } from "./store";
import { showTab } from "./tab";

interface QuestionCardProps {
    /** Whether the answer counted. */
    onAnswer: (id: string, answer: Answer) => boolean;
    onStop: () => void;
    open: OpenQuestion;
}

const button = "rounded-md px-3 py-1.5 text-sm font-medium focus-visible:ring-2 focus-visible:ring-gray-400 focus-visible:outline-none disabled:opacity-50";

const quietButton =
    "rounded px-1.5 py-0.5 text-xs font-medium underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-gray-400 focus-visible:outline-none";

/** A longer line is shown cut, with all of it one click away: what comes after it must not be pushed out of sight. */
const MAX_LINE_CHARS = 300;

function Line({ text }: { text: string }) {
    const [isWhole, setIsWhole] = useState(false);
    const isCut = text.length > MAX_LINE_CHARS && !isWhole;

    return (
        <li className="break-words whitespace-pre-wrap">
            {isCut ? `${text.slice(0, MAX_LINE_CHARS)}… ` : text}
            {isCut && (
                <button className={quietButton} onClick={() => setIsWhole(true)} type="button">
                    {`Show all ${String(text.length)} characters`}
                </button>
            )}
        </li>
    );
}

const isAtEnd = (box: HTMLElement): boolean => box.scrollHeight - box.scrollTop - box.clientHeight <= 4;

/**
 * What an agent wants to do in the person's browser, in words made here from the page (`agent.ts`). Over everything else in the panel until it is answered,
 * runs out or is stopped. Nothing in it comes from the page but the quoted names.
 */
export function QuestionCard({ onAnswer, onStop, open }: QuestionCardProps) {
    const { question } = open;
    const { address, agent, allowSite, chat, host, id, lines, tainted, thread } = question;
    const titleId = useId();
    const linesId = useId();
    const readId = useId();
    const endId = useId();
    const dialog = useRef<HTMLDialogElement>(null);
    const list = useRef<HTMLOListElement>(null);
    const deny = useRef<HTMLButtonElement>(null);
    /** The end of the steps was on screen once, so nothing in them went unseen. */
    const [hasSeenEnd, setHasSeenEnd] = useState(false);
    const [isReady, setIsReady] = useState(false);
    const [mayRead, setMayRead] = useState(false);
    const [isRefused, setIsRefused] = useState(false);

    useEffect(() => {
        dialog.current?.showModal();
        // A key pressed by accident says no.
        deny.current?.focus();

        const timer = setTimeout(setIsReady, SETTLE_MS, true);

        return () => clearTimeout(timer);
    }, []);

    // At the start and after every change of layout: the panel can be made wider while the card is open.
    useEffect(() => {
        const box = list.current;

        if (box === null) {
            return undefined;
        }

        const observer = new ResizeObserver(() => {
            if (isAtEnd(box)) {
                setHasSeenEnd(true);
            }
        });

        observer.observe(box);

        return () => observer.disconnect();
    }, []);

    const allow = () => {
        if (allowSite === undefined) {
            onAnswer(id, { allowed: true });

            return;
        }

        // The browser asks for the site itself, and only in the click that wants it: nothing may be awaited before this.
        const answered = chrome.permissions.request({ origins: [allowSite.origin] });

        void (async () => {
            if (!(await answered)) {
                setIsRefused(true);
            } else if (!onAnswer(id, { allowed: true, mode: mayRead ? "read" : "ask" })) {
                // The question was over before the browser's own was: what it granted is not kept.
                await releaseUnused();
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
            {address !== "" && <p className="mt-1 max-h-16 overflow-y-auto text-xs break-all text-gray-600 dark:text-gray-300">{address}</p>}
            {lines.length > 2 && <p className="mt-2 text-xs font-medium">{`${String(lines.length)} steps`}</p>}
            <ol
                className="mt-2 max-h-[40vh] list-decimal space-y-1 overflow-y-auto rounded-lg bg-gray-100 py-2 pr-3 pl-7 text-sm dark:bg-gray-900"
                id={linesId}
                onScroll={(event) => {
                    if (isAtEnd(event.currentTarget)) {
                        setHasSeenEnd(true);
                    }
                }}
                ref={list}
                // Reachable by keyboard: the answer waits for its end.
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- as above
                tabIndex={0}
            >
                {lines.map((line, index) => (
                    // eslint-disable-next-line react-x/no-array-index-key -- the lines of one question never change, and two can be alike
                    <Line key={index} text={line} />
                ))}
            </ol>
            {!hasSeenEnd && (
                <p className="mt-1 text-xs font-medium" id={endId}>
                    There is more. Scroll to the end before you allow it.
                </p>
            )}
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
                        <span>Let agents open and read this site without asking, in chats on the web that hold only my own words</span>
                    </label>
                </>
            )}
            <p aria-live="polite" className="mt-2 min-h-4 text-xs text-red-600 dark:text-red-400">
                {isRefused ? "The browser did not get your permission for this site, so nothing was opened." : ""}
            </p>
            <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
                <div className="mr-auto flex gap-1">
                    <button className={quietButton} onClick={onStop} type="button">
                        Stop agents
                    </button>
                    {address !== "" && (
                        <button
                            className={quietButton}
                            onClick={() => {
                                void showTab(thread);
                            }}
                            type="button"
                        >
                            Show tab
                        </button>
                    )}
                </div>
                <button
                    className={`${button} border border-gray-200 hover:bg-gray-100 dark:border-gray-700 dark:hover:bg-gray-800`}
                    onClick={() => onAnswer(id, { allowed: false, reason: "denied" })}
                    ref={deny}
                    type="button"
                >
                    Don’t allow
                </button>
                <button
                    aria-describedby={hasSeenEnd ? undefined : endId}
                    className={`${button} bg-gray-900 text-white hover:bg-gray-700 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-300`}
                    disabled={!isReady || !hasSeenEnd}
                    onClick={allow}
                    type="button"
                >
                    {allowSite === undefined ? "Allow once" : "Allow site"}
                </button>
            </div>
        </dialog>
    );
}
