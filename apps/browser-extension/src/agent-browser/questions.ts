/** The questions an agent's calls wait on, one after the other. The panel shows the first; nothing here answers one by itself but time and Stop. */
import type { Answer, Question } from "./agent";

/** A click this soon after a question appeared was meant for what was there before it. */
export const SETTLE_MS = 500;

export interface OpenQuestion {
    question: Question;
    shownAt: number;
    until: number;
}

interface Waiting extends OpenQuestion {
    settle: (answer: Answer) => void;
}

export interface Questions {
    /** Whether the answer counted: a question can end while the person answers it. */
    answer: (id: string, answer: Answer) => boolean;
    ask: (question: Question, until: number, aborted: AbortSignal) => Promise<Answer>;
    /** The question to show now. The same object until it changes, as React's external stores need. */
    current: () => OpenQuestion | undefined;
    subscribe: (listener: () => void) => () => void;
}

export const createQuestions = (now: () => number = Date.now): Questions => {
    const waiting: Waiting[] = [];
    const listeners = new Set<() => void>();
    let shown: OpenQuestion | undefined;

    const show = () => {
        const [first] = waiting;

        if (first?.question !== shown?.question) {
            shown = first === undefined ? undefined : { question: first.question, shownAt: now(), until: first.until };
        }

        for (const listener of listeners) {
            listener();
        }
    };

    const end = (id: string, answer: Answer) => {
        const index = waiting.findIndex((one) => one.question.id === id);

        if (index !== -1) {
            waiting.splice(index, 1)[0]?.settle(answer);
            show();
        }
    };

    return {
        answer: (id, answer) => {
            // Only the one on screen, and a yes only once it could be read and while it still counts.
            const counts = shown?.question.id === id && (!answer.allowed || (now() - shown.shownAt >= SETTLE_MS && now() < shown.until));

            if (counts) {
                end(id, answer);
            }

            return counts;
        },
        ask: async (question, until, aborted) =>
            await new Promise((resolve) => {
                const stop = () => {
                    end(question.id, { allowed: false, reason: "stopped" });
                };
                const timer = setTimeout(
                    () => {
                        end(question.id, { allowed: false, reason: "timeout" });
                    },
                    Math.max(0, until - now()),
                );

                waiting.push({
                    question,
                    settle: (answer) => {
                        clearTimeout(timer);
                        aborted.removeEventListener("abort", stop);
                        resolve(answer);
                    },
                    shownAt: 0,
                    until,
                });
                aborted.addEventListener("abort", stop);

                if (aborted.aborted) {
                    stop();
                } else {
                    show();
                }
            }),
        current: () => shown,
        subscribe: (listener) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
    };
};
