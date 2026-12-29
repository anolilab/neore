/**
 * What a page needs the person for: its camera or microphone, a user name and password, a dialog of its own, a file to save, a
 * certificate the system does not trust. The panel's controls ask, never a dialog of the system's, and every question names the site
 * as the browser knows it, not as the page calls itself. A question waits for its tab to be on screen, and goes with the page that asked it.
 */
import { randomUUID } from "node:crypto";

import { cutText } from "@neore/ai/utils";

import type { UntrustedCertificate } from "./certificate.js";

export type SiteQuestion =
    | (UntrustedCertificate & { kind: "certificate"; site: string })
    | { camera: boolean; kind: "media"; microphone: boolean; site: string }
    /** `encrypted` is false where others on the network could read the password: plain text, or a certificate nobody vouches for; `retry` after a refused one. */
    | { encrypted: boolean; kind: "login"; proxy: boolean; realm: string; retry: boolean; site: string }
    | { kind: "dialog"; message: string; site: string; type: "alert" | "confirm" }
    /** `from` is the server the file comes from, where that is not the page's own. */
    | { file: string; from?: string; kind: "download"; site: string };

export interface SiteAnswer {
    allow: boolean;
    password?: string;
    /** Keep the login until the app quits. */
    remember?: boolean;
    username?: string;
}

export type OpenQuestion = SiteQuestion & { id: string };

export const REFUSED: SiteAnswer = { allow: false };

/** Questions one page may have waiting. More are refused unasked. */
const MAX_WAITING = 3;
/** Dialogs one page may open before the rest are refused: a page must not hold its tab with them. */
const MAX_DIALOGS = 5;
const MAX_TEXT = 2000;
const MAX_FIELD = 1024;

/** The questions of one tab's page, first come first asked. */
export class Questions {
    private dialogs = 0;

    /** What the person refused this page: it is not asked for again until another page is there. */
    private readonly refused = new Set<SiteQuestion["kind"]>();

    private readonly waiting: { answer: (answer: SiteAnswer) => void; question: OpenQuestion }[] = [];

    public constructor(private readonly onChange: () => void) {}

    public current(): OpenQuestion | undefined {
        return this.waiting[0]?.question;
    }

    public async ask(question: SiteQuestion): Promise<SiteAnswer> {
        if (question.kind === "dialog") {
            this.dialogs += 1;
        }

        const isRepeated = this.waiting.some((open) => open.question.kind === question.kind);

        if (isRepeated || this.refused.has(question.kind) || this.waiting.length >= MAX_WAITING || this.dialogs > MAX_DIALOGS) {
            return REFUSED;
        }

        return await new Promise((resolve) => {
            this.waiting.push({ answer: resolve, question: { ...question, id: randomUUID() } });
            this.onChange();
        });
    }

    /** Answers one question, once. An answer to one that is gone does nothing. */
    public answer(id: string, answer: SiteAnswer): void {
        const index = this.waiting.findIndex((open) => open.question.id === id);
        const [open] = index === -1 ? [] : this.waiting.splice(index, 1);

        if (open !== undefined && !answer.allow && (open.question.kind === "media" || open.question.kind === "download")) {
            this.refused.add(open.question.kind);
        }

        open?.answer(answer);
        this.onChange();
    }

    /** Nobody waits for an answer any more, to anything or to one kind of question: it is refused. What the page was refused before stays so. */
    public withdraw(kind?: SiteQuestion["kind"]): void {
        const gone = this.waiting.filter((open) => kind === undefined || open.question.kind === kind);

        for (const open of gone) {
            this.waiting.splice(this.waiting.indexOf(open), 1);
            open.answer(REFUSED);
        }

        if (gone.length > 0) {
            this.onChange();
        }
    }

    /** Another page is there, which has asked for nothing and been refused nothing. */
    public reset(): void {
        this.dialogs = 0;
        this.refused.clear();
    }
}

/** An answer from the controls page. Anything unexpected is a no. */
export const readAnswer = (value: unknown): SiteAnswer => {
    const { allow, password, remember, username } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
    const field = (text: unknown): string => (typeof text === "string" ? text.slice(0, MAX_FIELD) : "");

    return allow === true ? { allow: true, password: field(password), remember: remember === true, username: field(username) } : REFUSED;
};

// eslint-disable-next-line no-control-regex -- control characters are what is being removed
const CONTROL = /[\u{0}-\u{8}\u{B}-\u{1F}\u{7F}\u{202A}-\u{202E}\u{2066}-\u{2069}]/gu;

/** Text of a page's own, shown beside the site's name: cut, and without the characters that move or hide text. */
export const pageText = (text: string): string => cutText(text.replaceAll(CONTROL, ""), MAX_TEXT);
