/**
 * The words of the jumps between a person's own messages, in the phone's own languages. English is the fallback. A count stands in a fixed
 * place or after a colon, so no language needs a plural form. `{position}`, `{total}`, `{place}` and `{preview}` are filled by `fill`.
 */
import { pickByLocale } from "@/notifications/approval-category";

import { fill } from "../collections/text";
import type { JumpEvent } from "./message-jump";

const en = {
    attachment: "Attachment",
    close: "Close",
    counterHint: "Opens the list of your messages",
    first: "This is your first message in this chat",
    listTitle: "Your messages",
    loadOlder: "Load older messages",
    looking: "Loading older messages",
    next: "Your next message",
    notFound: "No earlier message of yours in what was just loaded. Tap again to look further.",
    olderFailed: "Could not load older messages. You appear to be offline.",
    olderMissing: "Older messages are not loaded yet.",
    place: "Your message {position} of {total}",
    placeLoaded: "Your message {position} of {total} loaded",
    previous: "Your previous message",
    shown: "{position} of {total}",
    toLatest: "Jump to latest",
    toLatestLabel: "Jump to the latest message",
    total: "Yours: {total}",
    totalLabel: "Your messages: {total}",
    totalLoadedLabel: "Your messages loaded: {total}",
    went: "{place}: {preview}",
    wentToLatest: "At the latest message",
    working: "Working…",
    workingLabel: "Working. Jump to the latest message",
};

export type OwnMessagesText = typeof en;

const de: OwnMessagesText = {
    attachment: "Anhang",
    close: "Schließen",
    counterHint: "Öffnet die Liste deiner Nachrichten",
    first: "Das ist deine erste Nachricht in diesem Chat",
    listTitle: "Deine Nachrichten",
    loadOlder: "Ältere Nachrichten laden",
    looking: "Ältere Nachrichten werden geladen",
    next: "Deine nächste Nachricht",
    notFound: "Keine frühere Nachricht von dir in dem, was gerade geladen wurde. Tippe erneut, um weiterzusuchen.",
    olderFailed: "Ältere Nachrichten konnten nicht geladen werden. Du scheinst offline zu sein.",
    olderMissing: "Ältere Nachrichten sind noch nicht geladen.",
    place: "Deine Nachricht {position} von {total}",
    placeLoaded: "Deine Nachricht {position} von {total} geladenen",
    previous: "Deine vorherige Nachricht",
    shown: "{position} von {total}",
    toLatest: "Zur neuesten",
    toLatestLabel: "Zur neuesten Nachricht springen",
    total: "Von dir: {total}",
    totalLabel: "Deine Nachrichten: {total}",
    totalLoadedLabel: "Deine geladenen Nachrichten: {total}",
    went: "{place}: {preview}",
    wentToLatest: "Bei der neuesten Nachricht",
    working: "Arbeitet …",
    workingLabel: "Arbeitet. Zur neuesten Nachricht springen",
};

const es: OwnMessagesText = {
    attachment: "Adjunto",
    close: "Cerrar",
    counterHint: "Abre la lista de tus mensajes",
    first: "Este es tu primer mensaje en este chat",
    listTitle: "Tus mensajes",
    loadOlder: "Cargar mensajes anteriores",
    looking: "Cargando mensajes anteriores",
    next: "Tu mensaje siguiente",
    notFound: "No hay ningún mensaje tuyo anterior en lo que se acaba de cargar. Toca de nuevo para seguir buscando.",
    olderFailed: "No se pudieron cargar los mensajes anteriores. Parece que no tienes conexión.",
    olderMissing: "Los mensajes anteriores aún no están cargados.",
    place: "Tu mensaje {position} de {total}",
    placeLoaded: "Tu mensaje {position} de {total} cargados",
    previous: "Tu mensaje anterior",
    shown: "{position} de {total}",
    toLatest: "Ir al último",
    toLatestLabel: "Ir al último mensaje",
    total: "Tuyos: {total}",
    totalLabel: "Tus mensajes: {total}",
    totalLoadedLabel: "Tus mensajes cargados: {total}",
    went: "{place}: {preview}",
    wentToLatest: "En el último mensaje",
    working: "Trabajando…",
    workingLabel: "Trabajando. Ir al último mensaje",
};

const fr: OwnMessagesText = {
    attachment: "Pièce jointe",
    close: "Fermer",
    counterHint: "Ouvre la liste de vos messages",
    first: "C’est votre premier message dans cette discussion",
    listTitle: "Vos messages",
    loadOlder: "Charger les messages précédents",
    looking: "Chargement des messages précédents",
    next: "Votre message suivant",
    notFound: "Aucun message antérieur de votre part dans ce qui vient d’être chargé. Touchez à nouveau pour chercher plus loin.",
    olderFailed: "Impossible de charger les messages précédents. Vous semblez être hors ligne.",
    olderMissing: "Les messages précédents ne sont pas encore chargés.",
    place: "Votre message {position} sur {total}",
    placeLoaded: "Votre message {position} sur {total} chargés",
    previous: "Votre message précédent",
    shown: "{position} sur {total}",
    toLatest: "Aller au dernier",
    toLatestLabel: "Aller au dernier message",
    total: "De vous : {total}",
    totalLabel: "Vos messages : {total}",
    totalLoadedLabel: "Vos messages chargés : {total}",
    went: "{place} : {preview}",
    wentToLatest: "Au dernier message",
    working: "En cours…",
    workingLabel: "En cours. Aller au dernier message",
};

const it: OwnMessagesText = {
    attachment: "Allegato",
    close: "Chiudi",
    counterHint: "Apre l’elenco dei tuoi messaggi",
    first: "Questo è il tuo primo messaggio in questa chat",
    listTitle: "I tuoi messaggi",
    loadOlder: "Carica messaggi precedenti",
    looking: "Caricamento dei messaggi precedenti",
    next: "Il tuo messaggio successivo",
    notFound: "Nessun tuo messaggio precedente in ciò che è stato appena caricato. Tocca di nuovo per cercare oltre.",
    olderFailed: "Impossibile caricare i messaggi precedenti. Sembra che tu sia offline.",
    olderMissing: "I messaggi precedenti non sono ancora caricati.",
    place: "Il tuo messaggio {position} di {total}",
    placeLoaded: "Il tuo messaggio {position} di {total} caricati",
    previous: "Il tuo messaggio precedente",
    shown: "{position} di {total}",
    toLatest: "Vai all’ultimo",
    toLatestLabel: "Vai all’ultimo messaggio",
    total: "Tuoi: {total}",
    totalLabel: "I tuoi messaggi: {total}",
    totalLoadedLabel: "I tuoi messaggi caricati: {total}",
    went: "{place}: {preview}",
    wentToLatest: "All’ultimo messaggio",
    working: "In corso…",
    workingLabel: "In corso. Vai all’ultimo messaggio",
};

const ja: OwnMessagesText = {
    attachment: "添付ファイル",
    close: "閉じる",
    counterHint: "自分のメッセージの一覧を開きます",
    first: "このチャットで最初の自分のメッセージです",
    listTitle: "自分のメッセージ",
    loadOlder: "以前のメッセージを読み込む",
    looking: "以前のメッセージを読み込んでいます",
    next: "次の自分のメッセージ",
    notFound: "読み込んだ範囲に、これより前の自分のメッセージはありません。さらに探すには、もう一度タップしてください。",
    olderFailed: "以前のメッセージを読み込めませんでした。オフラインのようです。",
    olderMissing: "以前のメッセージはまだ読み込まれていません。",
    place: "自分のメッセージ {total} 件中 {position} 件目",
    placeLoaded: "読み込み済みの自分のメッセージ {total} 件中 {position} 件目",
    previous: "前の自分のメッセージ",
    shown: "{position} / {total}",
    toLatest: "最新へ移動",
    toLatestLabel: "最新のメッセージへ移動",
    total: "自分: {total}",
    totalLabel: "自分のメッセージ: {total}",
    totalLoadedLabel: "読み込み済みの自分のメッセージ: {total}",
    went: "{place}: {preview}",
    wentToLatest: "最新のメッセージです",
    working: "処理中…",
    workingLabel: "処理中。最新のメッセージへ移動",
};

const pl: OwnMessagesText = {
    attachment: "Załącznik",
    close: "Zamknij",
    counterHint: "Otwiera listę Twoich wiadomości",
    first: "To Twoja pierwsza wiadomość na tym czacie",
    listTitle: "Twoje wiadomości",
    loadOlder: "Wczytaj starsze wiadomości",
    looking: "Wczytywanie starszych wiadomości",
    next: "Twoja następna wiadomość",
    notFound: "W tym, co właśnie wczytano, nie ma Twojej wcześniejszej wiadomości. Dotknij ponownie, aby szukać dalej.",
    olderFailed: "Nie udało się wczytać starszych wiadomości. Wygląda na to, że jesteś offline.",
    olderMissing: "Starsze wiadomości nie są jeszcze wczytane.",
    place: "Twoja wiadomość {position} z {total}",
    placeLoaded: "Twoja wiadomość {position} z {total} wczytanych",
    previous: "Twoja poprzednia wiadomość",
    shown: "{position} z {total}",
    toLatest: "Do najnowszej",
    toLatestLabel: "Przejdź do najnowszej wiadomości",
    total: "Twoje: {total}",
    totalLabel: "Twoje wiadomości: {total}",
    totalLoadedLabel: "Twoje wczytane wiadomości: {total}",
    went: "{place}: {preview}",
    wentToLatest: "Przy najnowszej wiadomości",
    working: "Pracuje…",
    workingLabel: "Pracuje. Przejdź do najnowszej wiadomości",
};

const pt: OwnMessagesText = {
    attachment: "Anexo",
    close: "Fechar",
    counterHint: "Abre a lista das suas mensagens",
    first: "Esta é a sua primeira mensagem nesta conversa",
    listTitle: "As suas mensagens",
    loadOlder: "Carregar mensagens anteriores",
    looking: "A carregar mensagens anteriores",
    next: "A sua mensagem seguinte",
    notFound: "Nenhuma mensagem anterior sua no que acabou de ser carregado. Toque novamente para procurar mais atrás.",
    olderFailed: "Não foi possível carregar as mensagens anteriores. Parece estar sem ligação.",
    olderMissing: "As mensagens anteriores ainda não estão carregadas.",
    place: "A sua mensagem {position} de {total}",
    placeLoaded: "A sua mensagem {position} de {total} carregadas",
    previous: "A sua mensagem anterior",
    shown: "{position} de {total}",
    toLatest: "Ir para a última",
    toLatestLabel: "Ir para a última mensagem",
    total: "Suas: {total}",
    totalLabel: "As suas mensagens: {total}",
    totalLoadedLabel: "As suas mensagens carregadas: {total}",
    went: "{place}: {preview}",
    wentToLatest: "Na última mensagem",
    working: "A trabalhar…",
    workingLabel: "A trabalhar. Ir para a última mensagem",
};

const zh: OwnMessagesText = {
    attachment: "附件",
    close: "关闭",
    counterHint: "打开你的消息列表",
    first: "这是你在此聊天中的第一条消息",
    listTitle: "你的消息",
    loadOlder: "加载更早的消息",
    looking: "正在加载更早的消息",
    next: "你的下一条消息",
    notFound: "刚加载的内容中没有你更早的消息。再次点按可继续查找。",
    olderFailed: "无法加载更早的消息。你似乎处于离线状态。",
    olderMissing: "更早的消息尚未加载。",
    place: "你的消息，第 {position} 条，共 {total} 条",
    placeLoaded: "你的消息，第 {position} 条，已加载 {total} 条",
    previous: "你的上一条消息",
    shown: "{position} / {total}",
    toLatest: "跳至最新",
    toLatestLabel: "跳至最新消息",
    total: "你的：{total}",
    totalLabel: "你的消息：{total}",
    totalLoadedLabel: "已加载的你的消息：{total}",
    went: "{place}：{preview}",
    wentToLatest: "已在最新消息处",
    working: "正在处理…",
    workingLabel: "正在处理。跳至最新消息",
};

const TEXT: Readonly<Record<string, OwnMessagesText>> & { en: OwnMessagesText } = { de, en, es, fr, it, ja, pl, pt, zh };

export const ownMessagesText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): OwnMessagesText => pickByLocale(TEXT, locale);

interface Place {
    /** Whether `total` is the whole chat's count: while older messages are not loaded it is told as the count of the loaded ones. */
    isWhole: boolean;
    position: number | undefined;
    total: number;
}

/** The counter: "3 of 12", and "3 of 12+" while older messages are not loaded. */
export const counterText = ({ isWhole, position, total }: Place, text: OwnMessagesText = ownMessagesText()): string => {
    const shownTotal = isWhole ? String(total) : `${String(total)}+`;

    return position === undefined ? fill(text.total, { total: shownTotal }) : fill(text.shown, { position, total: shownTotal });
};

/** The counter in words, for a screen reader. */
export const placeText = ({ isWhole, position, total }: Place, text: OwnMessagesText = ownMessagesText()): string => {
    if (position === undefined) {
        return fill(isWhole ? text.totalLabel : text.totalLoadedLabel, { total });
    }

    return fill(isWhole ? text.place : text.placeLoaded, { position, total });
};

/** What a screen reader says after a tap: where it went, or why it went nowhere. `previewOf` gives a message's own words. */
export const jumpEventText = (event: JumpEvent, previewOf: (id: string) => string, text: OwnMessagesText = ownMessagesText()): string => {
    switch (event.kind) {
        case "failed": {
            return text.olderFailed;
        }
        case "first": {
            return text.first;
        }
        case "looking": {
            return text.looking;
        }
        case "notFound": {
            return text.notFound;
        }
        default: {
            return fill(text.went, { place: placeText(event, text), preview: previewOf(event.id) });
        }
    }
};
