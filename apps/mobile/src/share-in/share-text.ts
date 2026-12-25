/** The words of receiving a share, in the phone's own languages (as `chat/stop-text.ts`). English is the fallback. */
import { pickByLocale } from "@/notifications/approval-category";

const en = {
    opened: "The shared content is in a new chat. It is not sent yet.",
};

export type ShareText = typeof en;

const de: ShareText = {
    opened: "Der geteilte Inhalt steht in einem neuen Chat. Er ist noch nicht gesendet.",
};

const es: ShareText = {
    opened: "El contenido compartido está en un chat nuevo. Aún no se ha enviado.",
};

const fr: ShareText = {
    opened: "Le contenu partagé est dans une nouvelle discussion. Il n’est pas encore envoyé.",
};

const it: ShareText = {
    opened: "Il contenuto condiviso è in una nuova chat. Non è ancora stato inviato.",
};

const ja: ShareText = {
    opened: "共有された内容を新しいチャットに入れました。まだ送信されていません。",
};

const pl: ShareText = {
    opened: "Udostępniona treść jest w nowym czacie. Nie została jeszcze wysłana.",
};

const pt: ShareText = {
    opened: "O conteúdo partilhado está numa nova conversa. Ainda não foi enviado.",
};

const zh: ShareText = {
    opened: "分享的内容已放入新聊天，尚未发送。",
};

const TEXT: Readonly<Record<string, ShareText>> & { en: ShareText } = { de, en, es, fr, it, ja, pl, pt, zh };

export const shareText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): ShareText => pickByLocale(TEXT, locale);
