/** The words of the Stop control, in the phone's own languages (as `collections/text.ts`). English is the fallback. */
import { pickByLocale } from "@/notifications/approval-category";

const en = {
    failed: "Could not stop the reply. Try again.",
    groupStopping: "The conversation stops after the current speaker.",
    hostNotReached: "The reply stopped, but the stop did not reach the computer, so the agent may still be running.",
    hostRefused: "Only the owner of this chat can stop this agent.",
    label: "Stop reply",
    otherReply: "Another reply is running in this chat too. Stop them in the web app.",
    otherTurn: "A newer reply is running. Press Stop again to stop it.",
    ownerRun: "The owner's reply is running. Only they can stop it.",
    rateLimited: "Too many changes at once. Try again in a minute.",
    refused: "You do not have permission to stop the reply in this chat.",
    replying: "Replying",
    stop: "Stop",
};

export type StopText = typeof en;

const de: StopText = {
    failed: "Die Antwort konnte nicht gestoppt werden. Versuche es noch einmal.",
    groupStopping: "Die Unterhaltung endet nach dem aktuellen Beitrag.",
    hostNotReached: "Die Antwort wurde gestoppt, aber der Stopp hat den Computer nicht erreicht. Der Agent läuft möglicherweise noch.",
    hostRefused: "Nur wem dieser Chat gehört, kann diesen Agenten stoppen.",
    label: "Antwort stoppen",
    otherReply: "In diesem Chat läuft noch eine weitere Antwort. Stoppe sie in der Web-App.",
    otherTurn: "Eine neuere Antwort läuft. Drücke erneut auf Stopp, um sie zu stoppen.",
    ownerRun: "Es läuft eine Antwort der Person, der dieser Chat gehört. Nur sie kann sie stoppen.",
    rateLimited: "Zu viele Änderungen auf einmal. Versuche es in einer Minute erneut.",
    refused: "Du hast keine Berechtigung, die Antwort in diesem Chat zu stoppen.",
    replying: "Antwortet",
    stop: "Stopp",
};

const es: StopText = {
    failed: "No se pudo detener la respuesta. Inténtalo de nuevo.",
    groupStopping: "La conversación se detendrá después de la intervención actual.",
    hostNotReached: "La respuesta se detuvo, pero la orden no llegó al ordenador, así que puede que el agente siga en marcha.",
    hostRefused: "Solo quien es propietario de este chat puede detener este agente.",
    label: "Detener respuesta",
    otherReply: "Hay otra respuesta en curso en este chat. Detenlas en la aplicación web.",
    otherTurn: "Hay una respuesta más reciente en curso. Pulsa Detener otra vez para pararla.",
    ownerRun: "Se está generando una respuesta de la persona propietaria. Solo ella puede detenerla.",
    rateLimited: "Demasiados cambios a la vez. Inténtalo de nuevo en un minuto.",
    refused: "No tienes permiso para detener la respuesta en este chat.",
    replying: "Respondiendo",
    stop: "Detener",
};

const fr: StopText = {
    failed: "Impossible d’arrêter la réponse. Réessayez.",
    groupStopping: "La conversation s’arrêtera après l’intervention en cours.",
    hostNotReached: "La réponse est arrêtée, mais la demande n’a pas atteint l’ordinateur : l’agent est peut-être encore en cours.",
    hostRefused: "Seul le propriétaire de cette discussion peut arrêter cet agent.",
    label: "Arrêter la réponse",
    otherReply: "Une autre réponse est en cours dans cette discussion. Arrêtez-les dans l’application web.",
    otherTurn: "Une réponse plus récente est en cours. Appuyez de nouveau sur Arrêter pour l’interrompre.",
    ownerRun: "Une réponse du propriétaire est en cours. Seul le propriétaire peut l’arrêter.",
    rateLimited: "Trop de modifications à la fois. Réessayez dans une minute.",
    refused: "Vous n’avez pas l’autorisation d’arrêter la réponse dans cette discussion.",
    replying: "Réponse en cours",
    stop: "Arrêter",
};

const it: StopText = {
    failed: "Impossibile interrompere la risposta. Riprova.",
    groupStopping: "La conversazione si fermerà dopo l’intervento in corso.",
    hostNotReached: "La risposta è stata interrotta, ma il comando non ha raggiunto il computer: l’agente potrebbe essere ancora in esecuzione.",
    hostRefused: "Solo il proprietario di questa chat può fermare questo agente.",
    label: "Interrompi risposta",
    otherReply: "In questa chat è in corso anche un’altra risposta. Interrompile nell’app web.",
    otherTurn: "È in corso una risposta più recente. Premi di nuovo Interrompi per fermarla.",
    ownerRun: "È in corso una risposta del proprietario. Solo il proprietario può interromperla.",
    rateLimited: "Troppe modifiche in una volta. Riprova tra un minuto.",
    refused: "Non hai l’autorizzazione per interrompere la risposta in questa chat.",
    replying: "Risposta in corso",
    stop: "Interrompi",
};

const ja: StopText = {
    failed: "返信を停止できませんでした。もう一度お試しください。",
    groupStopping: "現在の発言が終わると会話は停止します。",
    hostNotReached: "返信は停止しましたが、停止の指示がコンピューターに届かなかったため、エージェントはまだ実行中の可能性があります。",
    hostRefused: "このエージェントを停止できるのは、このチャットの所有者だけです。",
    label: "返信を停止",
    otherReply: "このチャットでは別の返信も実行中です。ウェブアプリで停止してください。",
    otherTurn: "新しい返信が実行中です。停止するにはもう一度「停止」を押してください。",
    ownerRun: "所有者の返信を実行中です。停止できるのは所有者だけです。",
    rateLimited: "一度に多くの変更が行われました。1 分後にもう一度お試しください。",
    refused: "このチャットの返信を停止する権限がありません。",
    replying: "返信中",
    stop: "停止",
};

const pl: StopText = {
    failed: "Nie udało się zatrzymać odpowiedzi. Spróbuj ponownie.",
    groupStopping: "Rozmowa zatrzyma się po bieżącej wypowiedzi.",
    hostNotReached: "Odpowiedź została zatrzymana, ale polecenie nie dotarło do komputera, więc agent może nadal działać.",
    hostRefused: "Tylko właściciel tego czatu może zatrzymać tego agenta.",
    label: "Zatrzymaj odpowiedź",
    otherReply: "Na tym czacie trwa jeszcze inna odpowiedź. Zatrzymaj je w aplikacji internetowej.",
    otherTurn: "Trwa nowsza odpowiedź. Naciśnij ponownie Zatrzymaj, aby ją przerwać.",
    ownerRun: "Trwa odpowiedź właściciela. Tylko właściciel może ją zatrzymać.",
    rateLimited: "Zbyt wiele zmian naraz. Spróbuj ponownie za minutę.",
    refused: "Nie masz uprawnień, aby zatrzymać odpowiedź na tym czacie.",
    replying: "Odpowiada",
    stop: "Zatrzymaj",
};

const pt: StopText = {
    failed: "Não foi possível parar a resposta. Tente novamente.",
    groupStopping: "A conversa para depois da intervenção atual.",
    hostNotReached: "A resposta parou, mas o comando não chegou ao computador, por isso o agente pode continuar em execução.",
    hostRefused: "Só o proprietário desta conversa pode parar este agente.",
    label: "Parar resposta",
    otherReply: "Há outra resposta em curso nesta conversa. Pare-as na aplicação Web.",
    otherTurn: "Há uma resposta mais recente em curso. Toque em Parar novamente para a interromper.",
    ownerRun: "Está em curso uma resposta do proprietário. Só o proprietário a pode parar.",
    rateLimited: "Demasiadas alterações de uma vez. Tente novamente daqui a um minuto.",
    refused: "Não tem permissão para parar a resposta nesta conversa.",
    replying: "A responder",
    stop: "Parar",
};

const zh: StopText = {
    failed: "无法停止回复。请重试。",
    groupStopping: "对话将在当前发言结束后停止。",
    hostNotReached: "回复已停止，但停止指令未送达电脑，代理可能仍在运行。",
    hostRefused: "只有此聊天的所有者可以停止该代理。",
    label: "停止回复",
    otherReply: "此聊天中还有另一条回复正在运行。请在网页版中停止。",
    otherTurn: "有一条更新的回复正在运行。请再次点按“停止”。",
    ownerRun: "所有者的回复正在运行，只有所有者可以停止。",
    rateLimited: "操作过于频繁。请一分钟后重试。",
    refused: "你无权停止此聊天中的回复。",
    replying: "正在回复",
    stop: "停止",
};

const TEXT: Readonly<Record<string, StopText>> & { en: StopText } = { de, en, es, fr, it, ja, pl, pt, zh };

export const stopText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): StopText => pickByLocale(TEXT, locale);
