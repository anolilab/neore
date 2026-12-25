/**
 * What the phone tells the person when the answer to a coding agent's permission request could not be sent from its alert. The alert's
 * buttons open the app, so the app says so: the agent keeps waiting until the request is answered, on the card in the chat
 * (`chat/host-permissions/`), on the computer or on the web. An answer call that failed without a refusal may still have been queued, so
 * that case says it could not be confirmed instead of claiming it was not sent. The words are fixed and carry nothing of the request.
 */
import { pickByLocale } from "./approval-category";
import { HOST_ANSWER_UNKNOWN, HOST_COMMAND, HOST_PLAN } from "./host-permission-answer";

export interface HostAnswerFailedText {
    body: string;
    title: string;
}

const NOT_SENT: Readonly<Record<string, HostAnswerFailedText>> & { en: HostAnswerFailedText } = {
    de: { body: "Öffne den Chat, um zu antworten.", title: "Antwort nicht gesendet" },
    en: { body: "Open the chat to answer.", title: "Your answer was not sent" },
    es: { body: "Abre el chat para responder.", title: "Tu respuesta no se envió" },
    fr: { body: "Ouvrez la discussion pour répondre.", title: "Votre réponse n'a pas été envoyée" },
    it: { body: "Apri la chat per rispondere.", title: "La tua risposta non è stata inviata" },
    ja: { body: "チャットを開いて回答してください。", title: "回答を送信できませんでした" },
    pl: { body: "Otwórz czat, aby odpowiedzieć.", title: "Twoja odpowiedź nie została wysłana" },
    pt: { body: "Abra a conversa para responder.", title: "A sua resposta não foi enviada" },
    zh: { body: "请打开聊天进行回复。", title: "你的回复未发送" },
    // Traditional script, and the regions that use it: a region or script tag is looked up before the base language.
    "zh-hant": { body: "請開啟聊天進行回覆。", title: "你的回覆未送出" },
    "zh-hk": { body: "請開啟聊天進行回覆。", title: "你的回覆未送出" },
    "zh-mo": { body: "請開啟聊天進行回覆。", title: "你的回覆未送出" },
    "zh-tw": { body: "請開啟聊天進行回覆。", title: "你的回覆未送出" },
};

/** The same, for an Approve the phone declined to send because the request runs a command the alert cannot show. */
const NEEDS_READING: Readonly<Record<string, HostAnswerFailedText>> & { en: HostAnswerFailedText } = {
    de: { body: "Öffne den Chat, um ihn zu lesen und zu antworten.", title: "Diese Anfrage führt einen Befehl aus" },
    en: { body: "Open the chat to read it and answer.", title: "This request runs a command" },
    es: { body: "Abre el chat para leerlo y responder.", title: "Esta solicitud ejecuta un comando" },
    fr: { body: "Ouvrez la discussion pour la lire et répondre.", title: "Cette demande exécute une commande" },
    it: { body: "Apri la chat per leggerlo e rispondere.", title: "Questa richiesta esegue un comando" },
    ja: { body: "チャットを開き、内容を確認して回答してください。", title: "このリクエストはコマンドを実行します" },
    pl: { body: "Otwórz czat, aby je przeczytać i odpowiedzieć.", title: "To żądanie uruchamia polecenie" },
    pt: { body: "Abra a conversa para o ler e responder.", title: "Este pedido executa um comando" },
    zh: { body: "请打开聊天，查看后再回复。", title: "此请求会运行一个命令" },
    "zh-hant": { body: "請開啟聊天，查看後再回覆。", title: "此要求會執行一個指令" },
    "zh-hk": { body: "請開啟聊天，查看後再回覆。", title: "此要求會執行一個指令" },
    "zh-mo": { body: "請開啟聊天，查看後再回覆。", title: "此要求會執行一個指令" },
    "zh-tw": { body: "請開啟聊天，查看後再回覆。", title: "此要求會執行一個指令" },
};

/** The same, for an Approve the phone declined to send because the request proposes a plan the alert cannot show. */
const PLAN_NEEDS_READING: Readonly<Record<string, HostAnswerFailedText>> & { en: HostAnswerFailedText } = {
    de: { body: "Öffne den Chat, um ihn zu lesen und zu antworten.", title: "Diese Anfrage enthält einen Plan" },
    en: { body: "Open the chat to read it and answer.", title: "This request proposes a plan" },
    es: { body: "Abre el chat para leerlo y responder.", title: "Esta solicitud propone un plan" },
    fr: { body: "Ouvrez la discussion pour le lire et répondre.", title: "Cette demande propose un plan" },
    it: { body: "Apri la chat per leggerlo e rispondere.", title: "Questa richiesta propone un piano" },
    ja: { body: "チャットを開き、内容を確認して回答してください。", title: "このリクエストは計画を提案しています" },
    pl: { body: "Otwórz czat, aby go przeczytać i odpowiedzieć.", title: "To żądanie proponuje plan" },
    pt: { body: "Abra a conversa para o ler e responder.", title: "Este pedido propõe um plano" },
    zh: { body: "请打开聊天，查看后再回复。", title: "此请求提出了一个计划" },
    "zh-hant": { body: "請開啟聊天，查看後再回覆。", title: "此要求提出了一個計畫" },
    "zh-hk": { body: "請開啟聊天，查看後再回覆。", title: "此要求提出了一個計劃" },
    "zh-mo": { body: "請開啟聊天，查看後再回覆。", title: "此要求提出了一個計劃" },
    "zh-tw": { body: "請開啟聊天，查看後再回覆。", title: "此要求提出了一個計畫" },
};

/** The same, for an answer call that failed without a refusal (a lost connection): the answer may have been queued, so the text claims neither outcome. */
const UNCONFIRMED: Readonly<Record<string, HostAnswerFailedText>> & { en: HostAnswerFailedText } = {
    de: { body: "Sie wurde möglicherweise gesendet. Prüfe auf deinem Computer oder im Web, bevor du erneut antwortest.", title: "Antwort nicht bestätigt" },
    en: { body: "It may have been sent. Check on your computer or the web before you answer again.", title: "We could not confirm your answer" },
    es: { body: "Puede que se haya enviado. Revisa en tu ordenador o en la web antes de volver a responder.", title: "No pudimos confirmar tu respuesta" },
    fr: { body: "Elle a peut-être été envoyée. Vérifiez sur votre ordinateur ou sur le web avant de répondre à nouveau.", title: "Nous n'avons pas pu confirmer votre réponse" },
    it: { body: "Potrebbe essere stata inviata. Controlla sul computer o sul web prima di rispondere di nuovo.", title: "Non siamo riusciti a confermare la tua risposta" },
    ja: { body: "送信された可能性があります。もう一度回答する前に、パソコンまたはウェブで確認してください。", title: "回答を確認できませんでした" },
    pl: { body: "Mogła zostać wysłana. Sprawdź na komputerze lub w sieci, zanim odpowiesz ponownie.", title: "Nie udało się potwierdzić odpowiedzi" },
    pt: { body: "Pode ter sido enviada. Verifique no computador ou na web antes de responder de novo.", title: "Não foi possível confirmar a sua resposta" },
    zh: { body: "回复可能已发送。再次回复前，请先在电脑或网页上查看。", title: "无法确认你的回复" },
    "zh-hant": { body: "回覆可能已送出。再次回覆前，請先在電腦或網頁上查看。", title: "無法確認你的回覆" },
    "zh-hk": { body: "回覆可能已送出。再次回覆前，請先在電腦或網頁上查看。", title: "無法確認你的回覆" },
    "zh-mo": { body: "回覆可能已送出。再次回覆前，請先在電腦或網頁上查看。", title: "無法確認你的回覆" },
    "zh-tw": { body: "回覆可能已送出。再次回覆前，請先在電腦或網頁上查看。", title: "無法確認你的回覆" },
};

/** The same, for a chat that was locked since its alert: the phone cannot unlock it, so it is answered where it can be. */
const LOCKED: Readonly<Record<string, HostAnswerFailedText>> & { en: HostAnswerFailedText } = {
    de: { body: "Öffne Neore auf deinem Computer oder im Web, um zu antworten.", title: "Antwort nicht gesendet" },
    en: { body: "Open Neore on your computer or the web to answer.", title: "Your answer was not sent" },
    es: { body: "Abre Neore en tu ordenador o en la web para responder.", title: "Tu respuesta no se envió" },
    fr: { body: "Ouvrez Neore sur votre ordinateur ou sur le web pour répondre.", title: "Votre réponse n'a pas été envoyée" },
    it: { body: "Apri Neore sul computer o sul web per rispondere.", title: "La tua risposta non è stata inviata" },
    ja: { body: "パソコンまたはウェブで Neore を開いて回答してください。", title: "回答を送信できませんでした" },
    pl: { body: "Otwórz Neore na komputerze lub w sieci, aby odpowiedzieć.", title: "Twoja odpowiedź nie została wysłana" },
    pt: { body: "Abra o Neore no computador ou na web para responder.", title: "A sua resposta não foi enviada" },
    zh: { body: "请在电脑或网页上打开 Neore 进行回复。", title: "你的回复未发送" },
    // Traditional script, and the regions that use it: a region or script tag is looked up before the base language.
    "zh-hant": { body: "請在電腦或網頁上開啟 Neore 回覆。", title: "你的回覆未送出" },
    "zh-hk": { body: "請在電腦或網頁上開啟 Neore 回覆。", title: "你的回覆未送出" },
    "zh-mo": { body: "請在電腦或網頁上開啟 Neore 回覆。", title: "你的回覆未送出" },
    "zh-tw": { body: "請在電腦或網頁上開啟 Neore 回覆。", title: "你的回覆未送出" },
};

/** The text for each failure code the answer can end in; any code not listed is a refusal or a read that sent nothing. */
const textsFor = (code: string): Readonly<Record<string, HostAnswerFailedText>> & { en: HostAnswerFailedText } => {
    if (code === HOST_COMMAND) {
        return NEEDS_READING;
    }

    if (code === HOST_PLAN) {
        return PLAN_NEEDS_READING;
    }

    // The server's refusal of a locked chat (`throwThreadLocked`).
    if (code === "FORBIDDEN") {
        return LOCKED;
    }

    return code === HOST_ANSWER_UNKNOWN ? UNCONFIRMED : NOT_SENT;
};

/** The words for a failed answer, in the phone's language: one for an Approve refused for its command and one for its plan, one for an unknown outcome, one for a chat locked since, one for every other failure. */
export const hostAnswerFailedText = (code: string, locale: string | undefined): HostAnswerFailedText => pickByLocale(textsFor(code), locale);
