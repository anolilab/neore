"use client";

import { useLingui } from "@lingui/react/macro";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { describeLocalError } from "../lib/local-errors";
import useSmallJob, { SmallJobError } from "./use-small-job";

interface LocalModelAnswerOptions<Answer> {
    maxTokens: number;
    /** What the person is given once the model wrote something usable. Read again at that moment, so it sees what they changed meanwhile. */
    onAnswer: (answer: Answer) => void;
    /** The usable part of the model's text, or `undefined` for text that cannot be used. */
    read: (text: string) => Answer | undefined;
    system: string;
}

/**
 * Asks the person's own local model for a short text and hands over what `read` makes of it. Nobody reads the text once the component is gone, so the
 * model is stopped then. `failure` is the words for a model that could not be asked (never for one whose text `read` refused: that is `isUnusable`).
 */
const useLocalModelAnswer = <Answer>({ maxTokens, onAnswer, read, system }: LocalModelAnswerOptions<Answer>) => {
    const { i18n, t } = useLingui();
    const failureOf = (error: unknown): string => {
        if (!error) {
            return "";
        }

        return error instanceof SmallJobError ? i18n._(describeLocalError(error.info)) : t`Could not reach the server. Try again.`;
    };
    const askModel = useSmallJob();
    const closed = useRef<AbortController | null>(null);
    const { data, error, isPending, mutate } = useMutation({
        mutationFn: async (ask: { model: string; prompt: string }) => {
            const text = await askModel(ask.model, { maxTokens, prompt: ask.prompt, signal: closed.current?.signal, system });

            return read(text) ?? null;
        },
        networkMode: "always",
        onSuccess: (answer) => {
            if (answer !== null) {
                onAnswer(answer);
            }
        },
        retry: 0,
    });

    useEffect(() => {
        const controller = new AbortController();

        closed.current = controller;

        return () => {
            controller.abort();
        };
    }, []);

    const failure = failureOf(error);

    return { ask: mutate, failure, isPending, isUnusable: data === null };
};

export default useLocalModelAnswer;
