import { msg } from "@lingui/core/macro";

import type { Question } from "../components/questions";

/**
 * Kept out of `pricing-page.tsx`: the route's `head` reads these, so a module they live in stays in the first load,
 * and that page pulls in the chat answer components and with them the markdown renderer.
 */
export const PRICING_QUESTIONS: ReadonlyArray<Question> = [
    {
        answer: msg`The chat says so. The count starts again at midnight UTC, or you can upgrade.`,
        question: msg`What happens when a day is used up?`,
    },
    {
        answer: msg`Fast, low-cost ones, among them small models from OpenAI and Google. Several image models and a few for video are free too.`,
        question: msg`Which models are in the free plan?`,
    },
    {
        answer: msg`Yes. Add a key for OpenRouter, Google, Groq or xAI in the settings, and you pay that company for the models it runs. Each message still counts toward your day.`,
        question: msg`Can I use my own API key?`,
    },
    {
        answer: msg`In the settings, under Billing, “Manage subscription” opens the page where you change or end it. For Team, the owner who subscribed does this.`,
        question: msg`How do I cancel?`,
    },
];
