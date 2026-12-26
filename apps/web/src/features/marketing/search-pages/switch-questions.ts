import { msg } from "@lingui/core/macro";

import type { Question } from "../components/questions";

/** Kept out of `switch-page.tsx`: the route's `head` reads these, so a module they live in stays in the first load, with the page and its footer. */
export const SWITCH_QUESTIONS: ReadonlyArray<Question> = [
    {
        answer: msg`The title of every chat, and its messages in order, as you last saw them, with their dates where the export has them.`,
        question: msg`What comes along?`,
    },
    {
        answer: msg`Files and pictures from the old chats, earlier versions of answers you edited or asked for again, shared links, and which model wrote an answer. Keep your export if you need them.`,
        question: msg`What stays behind?`,
    },
    {
        answer: msg`Yes. ChatGPT’s own models are here too, beside Claude, Gemini and many more. You pick one for each chat.`,
        question: msg`Can I still use ChatGPT’s models?`,
    },
    {
        answer: msg`Yes. Ask your old assistant what it remembers, paste its answer, and choose the facts to keep. Memory is off until you turn it on.`,
        question: msg`Can it know what ChatGPT knows about me?`,
    },
    {
        answer: msg`No. The import changes nothing at ChatGPT, so you can use both for as long as you like.`,
        question: msg`Do I have to close my old account first?`,
    },
    {
        answer: msg`Nothing. The import is in the free plan, which has 20 messages a day. Pro has 1,000 and every model, for $20 a month.`,
        question: msg`What does it cost?`,
    },
];
