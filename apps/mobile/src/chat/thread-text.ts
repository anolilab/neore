/** The words of the actions on one chat (its list row's swipes, its title, the bar), in the phone's own languages. English is the fallback. */
import type { SnoozeChoice } from "@neore/client-runtime";
import { isSnoozedWithoutEnd } from "@neore/client-runtime";

import { pickByLocale } from "@/notifications/approval-category";

import { fill } from "./collections/text";

const en = {
    archive: "Archive",
    cancel: "Cancel",
    chatActions: "Snooze or archive this chat",
    delete: "Delete",
    hour: "1 hour",
    nextWeek: "Next week",
    none: "None",
    restore: "Restore",
    snooze: "Snooze",
    snoozedNoEnd: "Snoozed until you wake it",
    snoozedSection: "Snoozed: {count}",
    snoozedUntil: "Snoozed until {when}",
    swipeBody: "Swipe a chat in the list to act on it. Delete always asks first.",
    swipeLeft: "Swipe left",
    swipeRight: "Swipe right",
    swipeTitle: "Swipe actions",
    tomorrow: "Tomorrow",
    undo: "Undo",
    untilWoken: "Until I wake it",
    wake: "Wake",
};

export type ThreadText = typeof en;

const de: ThreadText = {
    archive: "Archivieren",
    cancel: "Abbrechen",
    chatActions: "Diesen Chat zurückstellen oder archivieren",
    delete: "Löschen",
    hour: "1 Stunde",
    nextWeek: "Nächste Woche",
    none: "Keine",
    restore: "Wiederherstellen",
    snooze: "Zurückstellen",
    snoozedNoEnd: "Zurückgestellt, bis du ihn weckst",
    snoozedSection: "Zurückgestellt: {count}",
    snoozedUntil: "Zurückgestellt bis {when}",
    swipeBody: "Wische einen Chat in der Liste, um etwas damit zu tun. Löschen fragt immer nach.",
    swipeLeft: "Nach links wischen",
    swipeRight: "Nach rechts wischen",
    swipeTitle: "Wischaktionen",
    tomorrow: "Morgen",
    undo: "Rückgängig",
    untilWoken: "Bis ich ihn wecke",
    wake: "Wecken",
};

const es: ThreadText = {
    archive: "Archivar",
    cancel: "Cancelar",
    chatActions: "Posponer o archivar este chat",
    delete: "Eliminar",
    hour: "1 hora",
    nextWeek: "La semana que viene",
    none: "Ninguna",
    restore: "Restaurar",
    snooze: "Posponer",
    snoozedNoEnd: "Pospuesto hasta que lo reactives",
    snoozedSection: "Pospuestos: {count}",
    snoozedUntil: "Pospuesto hasta {when}",
    swipeBody: "Desliza un chat de la lista para actuar sobre él. Eliminar siempre pregunta antes.",
    swipeLeft: "Deslizar a la izquierda",
    swipeRight: "Deslizar a la derecha",
    swipeTitle: "Acciones al deslizar",
    tomorrow: "Mañana",
    undo: "Deshacer",
    untilWoken: "Hasta que lo reactive",
    wake: "Reactivar",
};

const fr: ThreadText = {
    archive: "Archiver",
    cancel: "Annuler",
    chatActions: "Reporter ou archiver cette discussion",
    delete: "Supprimer",
    hour: "1 heure",
    nextWeek: "La semaine prochaine",
    none: "Aucune",
    restore: "Restaurer",
    snooze: "Reporter",
    snoozedNoEnd: "Reporté jusqu’à ce que vous le réactiviez",
    snoozedSection: "Reportées : {count}",
    snoozedUntil: "Reporté jusqu’à {when}",
    swipeBody: "Balayez une discussion de la liste pour agir dessus. La suppression demande toujours confirmation.",
    swipeLeft: "Balayer vers la gauche",
    swipeRight: "Balayer vers la droite",
    swipeTitle: "Actions de balayage",
    tomorrow: "Demain",
    undo: "Annuler l’action",
    untilWoken: "Jusqu’à ce que je la réactive",
    wake: "Réactiver",
};

const it: ThreadText = {
    archive: "Archivia",
    cancel: "Annulla",
    chatActions: "Posticipa o archivia questa chat",
    delete: "Elimina",
    hour: "1 ora",
    nextWeek: "Settimana prossima",
    none: "Nessuna",
    restore: "Ripristina",
    snooze: "Posticipa",
    snoozedNoEnd: "Posticipato finché non la riattivi",
    snoozedSection: "Posticipate: {count}",
    snoozedUntil: "Posticipato fino a {when}",
    swipeBody: "Scorri una chat dell’elenco per agire su di essa. L’eliminazione chiede sempre conferma.",
    swipeLeft: "Scorri a sinistra",
    swipeRight: "Scorri a destra",
    swipeTitle: "Azioni di scorrimento",
    tomorrow: "Domani",
    undo: "Annulla azione",
    untilWoken: "Finché non la riattivo",
    wake: "Riattiva",
};

const ja: ThreadText = {
    archive: "アーカイブ",
    cancel: "キャンセル",
    chatActions: "このチャットをスヌーズまたはアーカイブ",
    delete: "削除",
    hour: "1 時間",
    nextWeek: "来週",
    none: "なし",
    restore: "復元",
    snooze: "スヌーズ",
    snoozedNoEnd: "再開するまでスヌーズ中",
    snoozedSection: "スヌーズ中：{count}",
    snoozedUntil: "{when} までスヌーズ中",
    swipeBody: "一覧のチャットをスワイプして操作できます。削除の前には必ず確認します。",
    swipeLeft: "左にスワイプ",
    swipeRight: "右にスワイプ",
    swipeTitle: "スワイプ操作",
    tomorrow: "明日",
    undo: "元に戻す",
    untilWoken: "自分で再開するまで",
    wake: "スヌーズを解除",
};

const pl: ThreadText = {
    archive: "Archiwizuj",
    cancel: "Anuluj",
    chatActions: "Odłóż lub zarchiwizuj ten czat",
    delete: "Usuń",
    hour: "1 godzina",
    nextWeek: "Przyszły tydzień",
    none: "Brak",
    restore: "Przywróć",
    snooze: "Odłóż",
    snoozedNoEnd: "Odłożono, dopóki go nie wznowisz",
    snoozedSection: "Odłożone: {count}",
    snoozedUntil: "Odłożono do {when}",
    swipeBody: "Przesuń czat na liście, aby coś z nim zrobić. Usunięcie zawsze wymaga potwierdzenia.",
    swipeLeft: "Przesunięcie w lewo",
    swipeRight: "Przesunięcie w prawo",
    swipeTitle: "Działania przesunięcia",
    tomorrow: "Jutro",
    undo: "Cofnij",
    untilWoken: "Dopóki go nie wznowię",
    wake: "Wznów",
};

const pt: ThreadText = {
    archive: "Arquivar",
    cancel: "Cancelar",
    chatActions: "Adiar ou arquivar esta conversa",
    delete: "Eliminar",
    hour: "1 hora",
    nextWeek: "Próxima semana",
    none: "Nenhuma",
    restore: "Restaurar",
    snooze: "Adiar",
    snoozedNoEnd: "Adiado até o reativar",
    snoozedSection: "Adiadas: {count}",
    snoozedUntil: "Adiado até {when}",
    swipeBody: "Deslize uma conversa na lista para agir sobre ela. Eliminar pede sempre confirmação.",
    swipeLeft: "Deslizar para a esquerda",
    swipeRight: "Deslizar para a direita",
    swipeTitle: "Ações de deslize",
    tomorrow: "Amanhã",
    undo: "Anular",
    untilWoken: "Até eu a reativar",
    wake: "Reativar",
};

const zh: ThreadText = {
    archive: "归档",
    cancel: "取消",
    chatActions: "搁置或归档此聊天",
    delete: "删除",
    hour: "1 小时",
    nextWeek: "下周",
    none: "无",
    restore: "恢复",
    snooze: "搁置",
    snoozedNoEnd: "已搁置，直到你唤醒它",
    snoozedSection: "已搁置：{count}",
    snoozedUntil: "已暂时搁置至 {when}",
    swipeBody: "滑动列表中的聊天即可操作。删除前始终会先询问。",
    swipeLeft: "向左滑动",
    swipeRight: "向右滑动",
    swipeTitle: "滑动操作",
    tomorrow: "明天",
    undo: "撤销",
    untilWoken: "直到我唤醒它",
    wake: "唤醒",
};

const TEXT: Readonly<Record<string, ThreadText>> & { en: ThreadText } = { de, en, es, fr, it, ja, pl, pt, zh };

export const threadText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): ThreadText => pickByLocale(TEXT, locale);

/** The snooze choices, in the order they are offered; each is also the key of its words. */
export const SNOOZE_CHOICES: ReadonlyArray<SnoozeChoice> = ["hour", "tomorrow", "nextWeek", "untilWoken"];

/** When a snooze ends, in words: a snooze with no end holds a time that must never be printed. */
export const snoozedWords = (until: number, text: ThreadText): string => {
    if (isSnoozedWithoutEnd(until)) {
        return text.snoozedNoEnd;
    }

    return fill(text.snoozedUntil, { when: new Date(until).toLocaleString() });
};
