/**
 * The approval category the phone registers, without the device API: its actions, and the call that registers them through a
 * setter it is given. `approval-actions.ts` passes the real one.
 */
import {
    APPROVE_ACTION,
    DENY_ACTION,
    HOST_PERMISSION_CATEGORY,
    HOST_PERMISSION_DENY_ONLY_CATEGORY,
    TOOL_APPROVAL_CATEGORY,
    TOOL_DENY_ONLY_CATEGORY,
} from "./approval-response";

export interface ApprovalAction {
    buttonTitle: string;
    identifier: string;
    options: { isAuthenticationRequired: boolean; isDestructive?: boolean; opensAppToForeground: boolean };
}

/** Button titles per language, in the same locales as the rest of the phone's own text. English is the fallback. */
const ACTION_TITLES: Readonly<Record<string, { approve: string; deny: string }>> & { en: { approve: string; deny: string } } = {
    de: { approve: "Genehmigen", deny: "Ablehnen" },
    en: { approve: "Approve", deny: "Deny" },
    es: { approve: "Aprobar", deny: "Rechazar" },
    fr: { approve: "Approuver", deny: "Refuser" },
    it: { approve: "Approva", deny: "Nega" },
    ja: { approve: "承認", deny: "拒否" },
    pl: { approve: "Zatwierdź", deny: "Odrzuć" },
    pt: { approve: "Aprovar", deny: "Recusar" },
    zh: { approve: "批准", deny: "拒绝" },
    // Traditional script, and the regions that use it: a region or script tag is looked up before the base language.
    "zh-hant": { approve: "批准", deny: "拒絕" },
    "zh-hk": { approve: "批准", deny: "拒絕" },
    "zh-mo": { approve: "批准", deny: "拒絕" },
    "zh-tw": { approve: "批准", deny: "拒絕" },
};

/**
 * The titles for a coding agent's permission request, in the words of its card in the chat (`chat/host-permissions/text.ts`, which a test
 * holds them to; that table reads `pickByLocale` from here, so it is not imported).
 */
const HOST_ACTION_TITLES: Readonly<Record<string, { allow: string; decline: string }>> & { en: { allow: string; decline: string } } = {
    de: { allow: "Einmal erlauben", decline: "Ablehnen" },
    en: { allow: "Allow once", decline: "Decline" },
    es: { allow: "Permitir una vez", decline: "Rechazar" },
    fr: { allow: "Autoriser une fois", decline: "Refuser" },
    it: { allow: "Consenti una volta", decline: "Rifiuta" },
    ja: { allow: "今回だけ許可", decline: "拒否" },
    pl: { allow: "Zezwól raz", decline: "Odmów" },
    pt: { allow: "Permitir uma vez", decline: "Recusar" },
    zh: { allow: "允许一次", decline: "拒绝" },
    // Traditional script, as `ACTION_TITLES` has it.
    "zh-hant": { allow: "允許一次", decline: "拒絕" },
    "zh-hk": { allow: "允許一次", decline: "拒絕" },
    "zh-mo": { allow: "允許一次", decline: "拒絕" },
    "zh-tw": { allow: "允許一次", decline: "拒絕" },
};

const LOCALE_SEPARATOR = /[-_]/u;

/**
 * The entry of a per-language table for the most specific tag the phone's locale names that has one (`zh-Hant-TW`, then `zh-Hant`, then
 * `zh`), else the table's English entry.
 */
export const pickByLocale = <T>(table: Readonly<Record<string, T>> & { en: T }, locale: string | undefined): T => {
    const parts = (locale ?? "").toLowerCase().split(LOCALE_SEPARATOR);
    // Longest first: `zh-hant-tw`, `zh-hant`, `zh`.
    const candidates = parts.map((_part, index) => parts.slice(0, index + 1).join("-")).toReversed();
    // Own keys only: a language such as `constructor` must not read an inherited property.
    const tag = candidates.find((candidate) => Object.hasOwn(table, candidate));

    return tag === undefined ? table.en : (table[tag] as T);
};

/**
 * The two actions an alert carries, with their titles. Each one is answered only after the device is unlocked
 * (`isAuthenticationRequired`), so an alert read on a locked phone cannot submit an approval. Each opens the app, so the answer is
 * read there (`approval-tap-listener.ts`) even when the app was closed: a tap is never dropped.
 */
const approveAction = (buttonTitle: string): ApprovalAction => {
    return { buttonTitle, identifier: APPROVE_ACTION, options: { isAuthenticationRequired: true, opensAppToForeground: true } };
};

const denyAction = (buttonTitle: string): ApprovalAction => {
    return { buttonTitle, identifier: DENY_ACTION, options: { isAuthenticationRequired: true, isDestructive: true, opensAppToForeground: true } };
};

/** The actions a cloud tool approval's alert carries, titled in the phone's language. */
export const approvalActionsFor = (locale: string | undefined): ApprovalAction[] => {
    const titles = pickByLocale(ACTION_TITLES, locale);

    return [approveAction(titles.approve), denyAction(titles.deny)];
};

/** The actions a coding agent's permission alert carries: the same two answers, named and ordered as its card names them, Decline first. */
export const hostPermissionActionsFor = (locale: string | undefined): ApprovalAction[] => {
    const titles = pickByLocale(HOST_ACTION_TITLES, locale);

    return [denyAction(titles.decline), approveAction(titles.allow)];
};

/**
 * Registers the approval categories through `setCategory`, with a fresh copy of the actions: approve and deny, and deny alone
 * for an approval only read in the chat (`TOOL_DENY_ONLY_CATEGORY`), and for a host-run chat's permission request Decline and Allow
 * once, and Decline alone. A failure reaches the caller to retry.
 */
export const registerApprovalActionsWith = async (
    setCategory: (identifier: string, actions: ApprovalAction[]) => Promise<unknown>,
    locale?: string,
): Promise<void> => {
    await setCategory(TOOL_APPROVAL_CATEGORY, approvalActionsFor(locale));
    await setCategory(
        TOOL_DENY_ONLY_CATEGORY,
        approvalActionsFor(locale).filter((action) => action.identifier !== APPROVE_ACTION),
    );
    await setCategory(HOST_PERMISSION_CATEGORY, hostPermissionActionsFor(locale));
    await setCategory(
        HOST_PERMISSION_DENY_ONLY_CATEGORY,
        hostPermissionActionsFor(locale).filter((action) => action.identifier !== APPROVE_ACTION),
    );
};
