/**
 * The words of a sub-agent's question card, in the phone's own languages (the same locales as the notification texts; the phone has
 * no message catalogue). English is the fallback. `{name}` is filled by `fill` (`@/chat/collections/text`).
 */
import { pickByLocale } from "@/notifications/approval-category";

const en = {
    alreadyAnswered: "This question was already answered.",
    answerLabel: "Your answer",
    dismiss: "Dismiss",
    dismissed: "Dismissed. The sub-agent continues without an answer.",
    failed: "Could not send your answer. Try again.",
    headingMany: "{name} has a few questions",
    headingOne: "{name} has a question",
    moreWaiting: "More requests are waiting in the sub-agent's chat.",
    noteLabel: "Note (optional)",
    othersWaiting: "This sub-agent has other requests waiting. Answering this one lets it continue, and the others close unanswered.",
    pickMany: "Pick any",
    pickOne: "Pick one",
    rateLimited: "Too many answers at once. Try again in a minute.",
    send: "Send answer",
    sending: "Sending...",
    sent: "Answer sent. The sub-agent continues.",
    subAgent: "The sub-agent",
    waiting: "Waiting for your answer",
};

export type SubAgentQuestionText = typeof en;

const de: SubAgentQuestionText = {
    alreadyAnswered: "Diese Frage wurde schon beantwortet.",
    answerLabel: "Deine Antwort",
    dismiss: "Verwerfen",
    dismissed: "Verworfen. Der Sub-Agent macht ohne Antwort weiter.",
    failed: "Deine Antwort konnte nicht gesendet werden. Versuche es erneut.",
    headingMany: "{name} hat ein paar Fragen",
    headingOne: "{name} hat eine Frage",
    moreWaiting: "Im Chat des Sub-Agents warten weitere Anfragen.",
    noteLabel: "Notiz (optional)",
    othersWaiting: "Dieser Sub-Agent hat weitere Anfragen offen. Mit deiner Antwort macht er weiter, die anderen werden unbeantwortet geschlossen.",
    pickMany: "Beliebig viele wählen",
    pickOne: "Eine wählen",
    rateLimited: "Zu viele Antworten auf einmal. Versuche es in einer Minute erneut.",
    send: "Antwort senden",
    sending: "Wird gesendet...",
    sent: "Antwort gesendet. Der Sub-Agent macht weiter.",
    subAgent: "Der Sub-Agent",
    waiting: "Wartet auf deine Antwort",
};

const es: SubAgentQuestionText = {
    alreadyAnswered: "Esta pregunta ya se respondió.",
    answerLabel: "Tu respuesta",
    dismiss: "Descartar",
    dismissed: "Descartada. El subagente continúa sin respuesta.",
    failed: "No se pudo enviar tu respuesta. Inténtalo de nuevo.",
    headingMany: "{name} tiene algunas preguntas",
    headingOne: "{name} tiene una pregunta",
    moreWaiting: "Hay más solicitudes esperando en el chat del subagente.",
    noteLabel: "Nota (opcional)",
    othersWaiting: "Este subagente tiene otras solicitudes en espera. Al responder esta continúa, y las demás se cierran sin respuesta.",
    pickMany: "Elige las que quieras",
    pickOne: "Elige una",
    rateLimited: "Demasiadas respuestas a la vez. Inténtalo de nuevo en un minuto.",
    send: "Enviar respuesta",
    sending: "Enviando...",
    sent: "Respuesta enviada. El subagente continúa.",
    subAgent: "El subagente",
    waiting: "Esperando tu respuesta",
};

const fr: SubAgentQuestionText = {
    alreadyAnswered: "Il a déjà été répondu à cette question.",
    answerLabel: "Votre réponse",
    dismiss: "Ignorer",
    dismissed: "Ignorée. Le sous-agent continue sans réponse.",
    failed: "Impossible d'envoyer votre réponse. Réessayez.",
    headingMany: "{name} a quelques questions",
    headingOne: "{name} a une question",
    moreWaiting: "D'autres demandes attendent dans le chat du sous-agent.",
    noteLabel: "Note (facultatif)",
    othersWaiting: "Ce sous-agent a d'autres demandes en attente. Répondre à celle-ci le fait continuer, et les autres se ferment sans réponse.",
    pickMany: "Choisissez-en autant que voulu",
    pickOne: "Choisissez-en une",
    rateLimited: "Trop de réponses à la fois. Réessayez dans une minute.",
    send: "Envoyer la réponse",
    sending: "Envoi...",
    sent: "Réponse envoyée. Le sous-agent continue.",
    subAgent: "Le sous-agent",
    waiting: "En attente de votre réponse",
};

const it: SubAgentQuestionText = {
    alreadyAnswered: "A questa domanda è già stata data risposta.",
    answerLabel: "La tua risposta",
    dismiss: "Ignora",
    dismissed: "Ignorata. Il sub-agente prosegue senza risposta.",
    failed: "Impossibile inviare la tua risposta. Riprova.",
    headingMany: "{name} ha alcune domande",
    headingOne: "{name} ha una domanda",
    moreWaiting: "Altre richieste sono in attesa nella chat del sub-agente.",
    noteLabel: "Nota (facoltativa)",
    othersWaiting: "Questo sub-agente ha altre richieste in attesa. Rispondendo a questa prosegue, e le altre si chiudono senza risposta.",
    pickMany: "Scegline quante vuoi",
    pickOne: "Scegline una",
    rateLimited: "Troppe risposte insieme. Riprova tra un minuto.",
    send: "Invia risposta",
    sending: "Invio...",
    sent: "Risposta inviata. Il sub-agente prosegue.",
    subAgent: "Il sub-agente",
    waiting: "In attesa della tua risposta",
};

const ja: SubAgentQuestionText = {
    alreadyAnswered: "この質問にはすでに回答済みです。",
    answerLabel: "あなたの回答",
    dismiss: "閉じる",
    dismissed: "閉じました。サブエージェントは回答なしで続行します。",
    failed: "回答を送信できませんでした。もう一度お試しください。",
    headingMany: "{name}からいくつか質問があります",
    headingOne: "{name}から質問があります",
    moreWaiting: "サブエージェントのチャットで、ほかのリクエストが待っています。",
    noteLabel: "メモ（任意）",
    othersWaiting: "このサブエージェントにはほかにも待機中のリクエストがあります。これに回答すると続行し、ほかは回答なしで閉じられます。",
    pickMany: "複数選択できます",
    pickOne: "1つ選んでください",
    rateLimited: "一度に回答が多すぎます。1分後にもう一度お試しください。",
    send: "回答を送信",
    sending: "送信中...",
    sent: "回答を送信しました。サブエージェントが続行します。",
    subAgent: "サブエージェント",
    waiting: "あなたの回答を待っています",
};

const pl: SubAgentQuestionText = {
    alreadyAnswered: "Na to pytanie już odpowiedziano.",
    answerLabel: "Twoja odpowiedź",
    dismiss: "Odrzuć",
    dismissed: "Odrzucono. Subagent kontynuuje bez odpowiedzi.",
    failed: "Nie udało się wysłać odpowiedzi. Spróbuj ponownie.",
    headingMany: "{name} ma kilka pytań",
    headingOne: "{name} ma pytanie",
    moreWaiting: "W czacie subagenta czekają kolejne prośby.",
    noteLabel: "Notatka (opcjonalnie)",
    othersWaiting: "Ten subagent ma inne oczekujące prośby. Odpowiedź na tę pozwala mu kontynuować, a pozostałe zamkną się bez odpowiedzi.",
    pickMany: "Wybierz dowolną liczbę",
    pickOne: "Wybierz jedną",
    rateLimited: "Zbyt wiele odpowiedzi naraz. Spróbuj ponownie za minutę.",
    send: "Wyślij odpowiedź",
    sending: "Wysyłanie...",
    sent: "Odpowiedź wysłana. Subagent kontynuuje.",
    subAgent: "Subagent",
    waiting: "Czeka na Twoją odpowiedź",
};

const pt: SubAgentQuestionText = {
    alreadyAnswered: "Esta pergunta já foi respondida.",
    answerLabel: "Sua resposta",
    dismiss: "Dispensar",
    dismissed: "Dispensada. O subagente continua sem resposta.",
    failed: "Não foi possível enviar sua resposta. Tente novamente.",
    headingMany: "{name} tem algumas perguntas",
    headingOne: "{name} tem uma pergunta",
    moreWaiting: "Há mais solicitações aguardando no chat do subagente.",
    noteLabel: "Nota (opcional)",
    othersWaiting: "Este subagente tem outras solicitações aguardando. Responder esta o faz continuar, e as outras são fechadas sem resposta.",
    pickMany: "Escolha quantas quiser",
    pickOne: "Escolha uma",
    rateLimited: "Respostas demais ao mesmo tempo. Tente novamente em um minuto.",
    send: "Enviar resposta",
    sending: "Enviando...",
    sent: "Resposta enviada. O subagente continua.",
    subAgent: "O subagente",
    waiting: "Aguardando sua resposta",
};

const zh: SubAgentQuestionText = {
    alreadyAnswered: "这个问题已经回答过了。",
    answerLabel: "你的回答",
    dismiss: "忽略",
    dismissed: "已忽略。子代理将不带回答继续。",
    failed: "无法发送你的回答，请重试。",
    headingMany: "{name}有几个问题",
    headingOne: "{name}有一个问题",
    moreWaiting: "子代理的聊天中还有更多请求在等待。",
    noteLabel: "备注（可选）",
    othersWaiting: "这个子代理还有其他请求在等待。回答这一条后它会继续，其他请求将在未回答的情况下关闭。",
    pickMany: "可多选",
    pickOne: "选择一项",
    rateLimited: "一次回答过多，请一分钟后重试。",
    send: "发送回答",
    sending: "正在发送...",
    sent: "回答已发送，子代理继续。",
    subAgent: "子代理",
    waiting: "等待你的回答",
};

const TEXT: Readonly<Record<string, SubAgentQuestionText>> & { en: SubAgentQuestionText } = { de, en, es, fr, it, ja, pl, pt, zh };

/** The words in the phone's language: the locale's most specific tag that has a table, else English. */
export const subAgentQuestionText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): SubAgentQuestionText =>
    pickByLocale(TEXT, locale);

export const LOCALES = Object.keys(TEXT);
