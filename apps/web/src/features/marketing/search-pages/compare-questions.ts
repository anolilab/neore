import { msg } from "@lingui/core/macro";

import type { Question } from "../components/questions";

/** Kept out of `compare-page.tsx`: the route's `head` reads these, so a module they live in stays in the first load, with the page and its footer. */
export const COMPARE_QUESTIONS: ReadonlyArray<Question> = [
    {
        answer: msg`Small models from OpenAI and Google, and open ones such as DeepSeek, Qwen and Llama, are in the free plan. Claude, Grok and the strongest models from OpenAI and Google need Pro, which is $20 a month.`,
        question: msg`Which models can I compare for free?`,
    },
    {
        answer: msg`Yes. Each answer counts as one message, so a question to three models uses three of the day’s messages.`,
        question: msg`Does every answer count?`,
    },
    {
        answer: msg`Yes. Every answer is a chat of its own. Open the one you like in full and go on from there.`,
        question: msg`Can I go on with one of them?`,
    },
    {
        answer: msg`No. One Neore account is enough for all of them. You can add your own API keys if you have some.`,
        question: msg`Do I need an account with every model maker?`,
    },
];
