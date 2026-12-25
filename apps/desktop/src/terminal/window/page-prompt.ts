/**
 * The page's side of "a program in this terminal wants to open a page". One question at a time, in the order they came: a program that asks again cannot
 * change the address under a click. Pure state, so it is tested without a window.
 */
export interface PagePrompt {
    /** The person's answer to the question on screen. */
    answer: (opens: boolean) => void;
    ask: (address: string) => void;
    /** No more questions of this shell. */
    mute: () => void;
    /** The shell ended or restarted: its questions go with it. */
    reset: () => void;
}

interface PagePromptOptions {
    hide: () => void;
    /** How long a question stays up unanswered. */
    lapseMs: number;
    now: () => number;
    open: (address: string) => void;
    /** How long a question must have been on screen for an answer to count: a click meant for what was there before does not. */
    settleMs: number;
    show: (address: string) => void;
}

/** More than this wait only when something floods the terminal. */
const MAX_WAITING = 5;

export const createPagePrompt = ({ hide, lapseMs, now, open, settleMs, show }: PagePromptOptions): PagePrompt => {
    let isMuted = false;
    let waiting: string[] = [];
    let shownAt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const next = (): void => {
        clearTimeout(timer);

        const [address] = waiting;

        if (address === undefined) {
            hide();

            return;
        }

        shownAt = now();
        show(address);
        timer = setTimeout(() => {
            waiting.shift();
            next();
        }, lapseMs);
    };

    return {
        answer: (opens) => {
            const [address] = waiting;

            if (address === undefined || now() - shownAt < settleMs) {
                return;
            }

            waiting.shift();
            next();

            if (opens) {
                open(address);
            }
        },
        ask: (address) => {
            if (isMuted || waiting.length >= MAX_WAITING || waiting.includes(address)) {
                return;
            }

            waiting.push(address);

            if (waiting.length === 1) {
                next();
            }
        },
        mute: () => {
            isMuted = true;
            waiting = [];
            next();
        },
        reset: () => {
            isMuted = false;
            waiting = [];
            next();
        },
    };
};
