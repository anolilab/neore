/**
 * The mark on a user row's text that the owner did not type, though it reaches the row as their own: a draft the composer
 * was filled with from outside (a prompt link, the desktop shell, a saved prompt someone else wrote) and anything written
 * while an admin acts as the owner. Saved on the text part as `providerOptions.neore.notTyped`; the mark only ever
 * restricts (`vault/site-login-turn.ts` refuses a turn that holds one). An edit keeps the mark of the row it replaces.
 * No imports: the web app reads the mark too (`@neore/backend/not-typed-text`); the validator is `not-typed-text-validator.ts`.
 */
/**
 * Where a composer draft the owner did not type came from. The web client names it when it sends (`draft-origin.ts`): a link,
 * the desktop shell or the phone's share sheet (both `shellLink`), someone else's saved prompt, forwarded messages,
 * the assistant's words put in a draft (a reply sent on
 * as a prompt by Generate image or video, the question labels on answers moved out of a dismissed question card),
 * a suggestion (the model's follow-ups, the welcome screen's), the prompt improver's rewrite, a gallery item's stored
 * prompt, an organization's value filled into a prompt (a variable default, its name), and another person's message in a
 * shared chat put back into the composer (Restore to input). `computer` is a prompt a paired computer saved without
 * saying its owner typed it (a file-event hook's, an imported transcript's, an older app's); the server sets it. The
 * server also sets `extension` on whatever a browser extension's grant sends (it relays page and selection text,
 * `auth/lib/sign-in-standing.ts`); a client may name it too, which only restricts.
 */
export const NOT_TYPED_DRAFTS = [
    "promptLink",
    "shellLink",
    "sharedPrompt",
    "forwarded",
    "assistantText",
    "suggestion",
    "improvedPrompt",
    "galleryPrompt",
    "organizationValue",
    "collaborator",
    "extension",
    "computer",
] as const;

export type NotTypedDraft = (typeof NOT_TYPED_DRAFTS)[number];

/** What a send may name as `draftFrom`: a draft's source, or `impersonated` for a prompt an admin wrote as the owner, recalled. */
export type DraftFrom = NotTypedDraft | "impersonated";

export type NotTypedMarks = { draft?: NotTypedDraft; impersonated?: true };

/** What a prompt a paired computer saves is marked with, unless it says that its owner typed it. */
export const COMPUTER_MARKS: NotTypedMarks = { draft: "computer" };

const isNotTypedDraft = (value: unknown): value is NotTypedDraft => (NOT_TYPED_DRAFTS as ReadonlyArray<unknown>).includes(value);

/** A request's `draftFrom`: `undefined` when it names none, `null` when it names something unknown (refused). */
export const parseNotTypedDraft = (value: unknown): DraftFrom | null | undefined => {
    if (value === undefined) {
        return undefined;
    }

    return value === "impersonated" || isNotTypedDraft(value) ? value : null;
};

/** The marks a send's `draftFrom` stands for. */
export const notTypedMarksOfDraftFrom = (draftFrom: DraftFrom | undefined): NotTypedMarks => {
    if (draftFrom === undefined) {
        return {};
    }

    return draftFrom === "impersonated" ? { impersonated: true } : { draft: draftFrom };
};

/** The `draftFrom` that sends a stored prompt's marks again (prompt history, Restore to input): an admin's writing first. */
export const draftFromOfMarks = (marks: NotTypedMarks): DraftFrom | undefined => (marks.impersonated === true ? "impersonated" : marks.draft);

/** Whether the `computer` mark is all there is: nobody said who typed the prompt, and nothing says that somebody else did. */
export const isUnclaimedByComputer = (marks: NotTypedMarks): boolean => marks.draft === "computer" && marks.impersonated !== true;

export const hasNotTypedMarks = (marks: NotTypedMarks): boolean => marks.draft !== undefined || marks.impersonated === true;

/** Both marks, the first draft named winning; either one marks. */
export const mergeNotTypedMarks = (...all: ReadonlyArray<NotTypedMarks>): NotTypedMarks => {
    const draft = all.find((marks) => marks.draft !== undefined)?.draft;

    return {
        ...(draft !== undefined && { draft }),
        ...(all.some((marks) => marks.impersonated === true) && { impersonated: true as const }),
    };
};

/** The marks on one part. Anything there that is not a known mark still reads as marked (`impersonated`): fail closed. */
export const notTypedMarksOfPart = (part: { providerOptions?: unknown }): NotTypedMarks => {
    const mark = (part.providerOptions as { neore?: { notTyped?: unknown } } | undefined)?.neore?.notTyped;

    if (mark === undefined) {
        return {};
    }

    if (typeof mark !== "object" || mark === null) {
        return { impersonated: true };
    }

    const { draft, impersonated } = mark as { draft?: unknown; impersonated?: unknown };
    const known: NotTypedMarks = { ...(isNotTypedDraft(draft) && { draft }), ...(impersonated === true && { impersonated: true as const }) };

    return hasNotTypedMarks(known) ? known : { impersonated: true };
};

/** The marks of a stored user message, over all its parts, so an edit of it keeps them. */
export const notTypedMarksOfMessage = (message: { content?: unknown; role?: unknown } | undefined): NotTypedMarks => {
    if (message?.role !== "user" || !Array.isArray(message.content)) {
        return {};
    }

    return mergeNotTypedMarks(...(message.content as ReadonlyArray<{ providerOptions?: unknown }>).map((part) => notTypedMarksOfPart(part)));
};

/** `part` with the marks added to what its `providerOptions.neore` already holds (a guest or outside-agent mark stays); unchanged without marks. */
export const withNotTypedMarks = <P extends object>(part: P, marks: NotTypedMarks): P => {
    if (!hasNotTypedMarks(marks)) {
        return part;
    }

    const options = ((part as { providerOptions?: unknown }).providerOptions ?? {}) as Record<string, Record<string, unknown>>;

    return { ...part, providerOptions: { ...options, neore: { ...options.neore, notTyped: marks } } };
};

type MarkedTextPart = { providerOptions?: Record<string, Record<string, unknown>>; text: string; type: "text" };

/** A user message's content for `text`: the plain string the owner typed, or one marked text part. */
export const userTextContent = (text: string, marks: NotTypedMarks): string | MarkedTextPart[] =>
    hasNotTypedMarks(marks) ? [withNotTypedMarks<MarkedTextPart>({ text, type: "text" }, marks)] : text;

/** A stateless run's `prompt`, which it saves again as a new row: the saved prompt's marks go with it. */
export const statelessPrompt = (text: string, marks: NotTypedMarks): string | [{ content: MarkedTextPart[]; role: "user" }] => {
    const content = userTextContent(text, marks);

    return typeof content === "string" ? content : [{ content, role: "user" }];
};

/** What a message box knows about its text: whether the person typed all of it, and whether the app ever put any in. */
export interface TypedBox {
    readonly isTyped: boolean;
    readonly wasFilled: boolean;
}

/**
 * When a send may say that the person typed the message (`typed`), which lets their other agents read it. One rule for every message box:
 *
 * - Once the app put text in, the claim is gone. It comes back only with a send that empties the box, never by emptying it by hand.
 * - An undo can bring the app's text back, also after a send: it ends the claim in a box that ever held some.
 *
 * The desktop's window keeps a copy of the rule (`apps/desktop/src/device/window/prompt-drafts.ts`), checked with the same cases
 * (`backend/test/typed-box-cases.ts`).
 *
 * It is no module of its own, because the web's chat store needs it: one more module in the web's entry chunk makes the bundler fold several small
 * shared chunks into it (+2.1 KiB gzip, `scripts/check-web-bundle.ts`).
 */
export const typedBox = {
    empty: { isTyped: true, wasFilled: false } as TypedBox,
    /** The app put text in. */
    filled: (): TypedBox => {
        return { isTyped: false, wasFilled: true };
    },
    /** A send took the text, all of it or some. */
    sent: (box: TypedBox, isEmpty: boolean): TypedBox => {
        return { ...box, isTyped: box.isTyped || isEmpty };
    },
    /** An undo or a redo changed the text. */
    undone: (box: TypedBox): TypedBox => {
        return { ...box, isTyped: box.isTyped && !box.wasFilled };
    },
};
