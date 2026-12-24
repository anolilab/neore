/** The words of receiving a share, in the phone's own languages (as `chat/stop-text.ts`). English is the fallback. */
import { pickByLocale } from "@/notifications/approval-category";

const en = {
    opened: "The shared content is in a new chat. It is not sent yet.",
    unsupported: "Neore can only take shared text and links.",
};

export type ShareText = typeof en;

const de: ShareText = {
    opened: "Der geteilte Inhalt steht in einem neuen Chat. Er ist noch nicht gesendet.",
    unsupported: "Neore kann nur geteilten Text und Links übernehmen.",
};

const es: ShareText = {
    opened: "El contenido compartido está en un chat nuevo. Aún no se ha enviado.",
    unsupported: "Neore solo puede recibir texto y enlaces compartidos.",
};

const fr: ShareText = {
    opened: "Le contenu partagé est dans une nouvelle discussion. Il n’est pas encore envoyé.",
    unsupported: "Neore ne peut recevoir que du texte et des liens partagés.",
};

const it: ShareText = {
    opened: "Il contenuto condiviso è in una nuova chat. Non è ancora stato inviato.",
    unsupported: "Neore può ricevere solo testo e link condivisi.",
};

const ja: ShareText = {
    opened: "共有された内容を新しいチャットに入れました。まだ送信されていません。",
    unsupported: "Neore が受け取れる共有はテキストとリンクだけです。",
};

const pl: ShareText = {
    opened: "Udostępniona treść jest w nowym czacie. Nie została jeszcze wysłana.",
    unsupported: "Neore może przyjąć tylko udostępniony tekst i linki.",
};

const pt: ShareText = {
    opened: "O conteúdo partilhado está numa nova conversa. Ainda não foi enviado.",
    unsupported: "O Neore só pode receber texto e ligações partilhados.",
};

const zh: ShareText = {
    opened: "分享的内容已放入新聊天，尚未发送。",
    unsupported: "Neore 只能接收分享的文本和链接。",
};

const TEXT: Readonly<Record<string, ShareText>> & { en: ShareText } = { de, en, es, fr, it, ja, pl, pt, zh };

export const shareText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): ShareText => pickByLocale(TEXT, locale);
