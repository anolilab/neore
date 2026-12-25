/** The words of the suggested next prompt, in the phone's own languages (as `stop-text.ts`). English is the fallback. */
import { pickByLocale } from "@/notifications/approval-category";

const en = {
    hint: "Tap, or type a space, to use it",
    label: "Suggested next message",
};

export type SuggestionText = typeof en;

const de: SuggestionText = {
    hint: "Zum Übernehmen antippen oder ein Leerzeichen eingeben",
    label: "Vorschlag für die nächste Nachricht",
};

const es: SuggestionText = {
    hint: "Toca o escribe un espacio para usarlo",
    label: "Siguiente mensaje sugerido",
};

const fr: SuggestionText = {
    hint: "Touchez ou tapez un espace pour l’utiliser",
    label: "Message suivant suggéré",
};

const it: SuggestionText = {
    hint: "Tocca o digita uno spazio per usarlo",
    label: "Prossimo messaggio suggerito",
};

const ja: SuggestionText = {
    hint: "タップするかスペースを入力すると使えます",
    label: "次のメッセージの候補",
};

const pl: SuggestionText = {
    hint: "Dotknij lub wpisz spację, aby użyć",
    label: "Sugerowana następna wiadomość",
};

const pt: SuggestionText = {
    hint: "Toque ou escreva um espaço para usar",
    label: "Próxima mensagem sugerida",
};

const zh: SuggestionText = {
    hint: "点按或输入空格即可使用",
    label: "建议的下一条消息",
};

const TEXT: Readonly<Record<string, SuggestionText>> & { en: SuggestionText } = { de, en, es, fr, it, ja, pl, pt, zh };

export const suggestionText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): SuggestionText => pickByLocale(TEXT, locale);
