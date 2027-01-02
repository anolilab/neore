/**
 * The headline a push notification shows. Push is rendered by the service
 * worker from the payload alone, so it cannot use the page's locale catalog;
 * English here, and the in-app inbox words the same types in the viewer's
 * language (`features/notifications/lib/notification-labels.ts`).
 */
import { cutText } from "../lib/cut-text";
import { REASON_TEXT, watchReasonsOf } from "../source-control/pr-watch-logic";
import type { NotificationOutcome } from "./validators";

const HEADLINES: Record<string, Partial<Record<NotificationOutcome, string>> & { success: string }> = {
    archived_chats: { success: "Archived chats will be deleted in a week" },
    ask_user: { success: "A question is waiting for you" },
    chat_import: { failure: "Chat import failed", success: "Chat import finished" },
    coding_agent: { failure: "Coding agent run failed", success: "Coding agent run finished" },
    command_ended: { success: "A command on your computer ended" },
    connector_sign_in: { success: "A connector needs you to sign in again" },
    daily_brief: { success: "Your daily brief" },
    data_export: { failure: "Data export failed", success: "Your data export is ready" },
    device_paired: { success: "A new device signed in" },
    eval: { failure: "Eval run failed", success: "Eval run finished" },
    input_needed: { success: "A command on your computer needs you" },
    pull_request_watch: { success: "A pull request you watch changed" },
    review_request: { success: "Your review was requested" },
    secret_request: { success: "The assistant is asking for a secret" },
    sub_agent: { failure: "Sub-agent failed", success: "Sub-agent finished" },
    task: { failure: "Task failed", skipped: "Task skipped", stopped: "Task stopped", success: "Task finished", waiting: "A task waits for you" },
    task_stuck: { success: "A task is stuck" },
    teammate_message: { success: "Someone wants to add to your reply" },
    tool_approval: { success: "A tool call needs your approval" },
    trigger: { failure: "Trigger run failed", skipped: "Trigger run skipped", stopped: "Trigger run stopped", success: "Trigger run finished" },
    usage_alert: { success: "A usage alert was triggered" },
};

export const pushTitle = (type: string, outcome: NotificationOutcome | undefined): string => {
    const headline = HEADLINES[type];

    if (!headline) {
        return "Neore";
    }

    return (outcome && headline[outcome]) ?? headline.success;
};

/** Push body cap, well inside the 4 KiB a push service accepts after encryption. */
const PUSH_BODY_MAX = 300;

/**
 * The headline and text of a push, the same for a browser (Web Push) and for the text a phone fetches
 * (`phone-content.ts`): the type's headline, then the subject and its body, capped.
 */
export const pushHeadline = (notification: { body?: string; outcome?: NotificationOutcome; title: string; type: string }): { body: string; title: string } => {
    // A watch notice's body is its reason keys: worded here in English, as the headlines are.
    const text =
        notification.type === "pull_request_watch"
            ? watchReasonsOf(notification.body)
                  .map((reason) => REASON_TEXT[reason])
                  .join("; ")
            : notification.body;
    // This subject is a bare number.
    const subject = notification.type === "archived_chats" ? `Chats: ${notification.title}. Open to see them or keep one.` : notification.title;

    return {
        body: cutText(text ? `${subject}\n${text}` : subject, PUSH_BODY_MAX),
        title: pushTitle(notification.type, notification.outcome),
    };
};

const WAITING_ON_A_PERSON: ReadonlySet<string> = new Set(["ask_user", "input_needed", "secret_request", "tool_approval"]);

/**
 * A run blocked on the user (a tool call to approve, a question to answer, a secret to give) is
 * pushed `high`, so a dozing phone wakes for it; everything else waits for the
 * device's next convenient moment.
 */
export const pushUrgency = (type: string): "high" | "normal" => (WAITING_ON_A_PERSON.has(type) ? "high" : "normal");

/**
 * The only text a phone push carries through Expo, Apple and Google: a generic
 * alert, the same for every notification. Worded in the phone's language, with
 * the same locales as the web app; English while the phone's language is not
 * known (`userSettings.language` is the language for AI replies, not this).
 */
const PHONE_PLACEHOLDER_BODIES: Readonly<Record<string, string>> = {
    de: "Du hast eine neue Benachrichtigung",
    en: "You have a new notification",
    es: "Tienes una notificación nueva",
    fr: "Vous avez une nouvelle notification",
    it: "Hai una nuova notifica",
    ja: "新しい通知があります",
    pl: "Masz nowe powiadomienie",
    pt: "Você tem uma nova notificação",
    zh: "你有一条新通知",
};

export const PHONE_PLACEHOLDER_TITLE = "Neore";

const LANGUAGE_SEPARATOR = /[-_]/u;

/** The title an approval alert shows for a call whose tool name cannot be read back, worded like the rest of the phone's alerts. */
const APPROVAL_TOOL_FALLBACKS: Readonly<Record<string, string>> = {
    de: "Ein Werkzeug",
    en: "A tool",
    es: "Una herramienta",
    fr: "Un outil",
    it: "Uno strumento",
    ja: "ツール",
    pl: "Narzędzie",
    pt: "Uma ferramenta",
    zh: "一个工具",
};

/** The table entry for the phone's language, English when it is not known or has no entry. */
const localized = (table: Readonly<Record<string, string>>, language: string | undefined): string => {
    const base = language?.toLowerCase().split(LANGUAGE_SEPARATOR, 1)[0] ?? "en";

    // Own keys only: a language such as `constructor` must not read an inherited property.
    return Object.hasOwn(table, base) ? (table[base] as string) : (table.en as string);
};

export const phonePlaceholderBody = (language: string | undefined): string => localized(PHONE_PLACEHOLDER_BODIES, language);

export const approvalToolFallback = (language: string | undefined): string => localized(APPROVAL_TOOL_FALLBACKS, language);
