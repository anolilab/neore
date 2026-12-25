/** The words of the actions on one chat (its list row's swipes, its title, the bar), in the phone's own languages. English is the fallback. */
import type { SnoozeChoice, SnoozeColumns, SnoozeEnd, SnoozeWake } from "@neore/client-runtime";
import { isSnoozedWithoutEnd, UNTIL_PULL_REQUEST_CHANGE } from "@neore/client-runtime";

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
    pullRequestChange: "Until its pull request changes",
    pullRequestsChange: "Until any of its pull requests changes",
    pullRequestsOfAll: "Until their pull requests change",
    requestTitle: "Pull request",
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
    wakeReasons: {
        checks_failed: "{request}: checks failed",
        checks_passed: "{request}: checks passed",
        closed: "{request}: closed",
        comment: "{request}: new comment",
        commit: "{request}: new commit",
        conflict: "{request}: conflict with its base branch",
        merged: "{request}: merged",
        review: "{request}: new review",
        unreadable: "{request}: can no longer be read",
        updated: "{request}: changed",
    } satisfies Record<SnoozeWake["reason"], string>,
    withoutPullRequest: "Left as they are, with no open pull request: {count}",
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
    pullRequestChange: "Bis sich sein Pull Request ändert",
    pullRequestsChange: "Bis sich einer seiner Pull Requests ändert",
    pullRequestsOfAll: "Bis sich ihre Pull Requests ändern",
    requestTitle: "Pull Request",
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
    wakeReasons: {
        checks_failed: "{request}: Prüfungen fehlgeschlagen",
        checks_passed: "{request}: Prüfungen bestanden",
        closed: "{request}: geschlossen",
        comment: "{request}: neuer Kommentar",
        commit: "{request}: neuer Commit",
        conflict: "{request}: Konflikt mit dem Basis-Branch",
        merged: "{request}: gemergt",
        review: "{request}: neues Review",
        unreadable: "{request}: nicht mehr lesbar",
        updated: "{request}: geändert",
    },
    withoutPullRequest: "Unverändert, da ohne offenen Pull Request: {count}",
};

const es: ThreadText = {
    archive: "Archivar",
    cancel: "Cancelar",
    chatActions: "Posponer o archivar este chat",
    delete: "Eliminar",
    hour: "1 hora",
    nextWeek: "La semana que viene",
    none: "Ninguna",
    pullRequestChange: "Hasta que cambie su pull request",
    pullRequestsChange: "Hasta que cambie alguno de sus pull requests",
    pullRequestsOfAll: "Hasta que cambien sus pull requests",
    requestTitle: "Pull request",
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
    wakeReasons: {
        checks_failed: "{request}: comprobaciones fallidas",
        checks_passed: "{request}: comprobaciones superadas",
        closed: "{request}: cerrado",
        comment: "{request}: comentario nuevo",
        commit: "{request}: commit nuevo",
        conflict: "{request}: conflicto con su rama base",
        merged: "{request}: fusionado",
        review: "{request}: revisión nueva",
        unreadable: "{request}: ya no se puede leer",
        updated: "{request}: ha cambiado",
    },
    withoutPullRequest: "Sin cambios, por no tener un pull request abierto: {count}",
};

const fr: ThreadText = {
    archive: "Archiver",
    cancel: "Annuler",
    chatActions: "Reporter ou archiver cette discussion",
    delete: "Supprimer",
    hour: "1 heure",
    nextWeek: "La semaine prochaine",
    none: "Aucune",
    pullRequestChange: "Jusqu’à ce que sa pull request change",
    pullRequestsChange: "Jusqu’à ce que l’une de ses pull requests change",
    pullRequestsOfAll: "Jusqu’à ce que leurs pull requests changent",
    requestTitle: "Pull request",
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
    wakeReasons: {
        checks_failed: "{request} : vérifications échouées",
        checks_passed: "{request} : vérifications réussies",
        closed: "{request} : fermée",
        comment: "{request} : nouveau commentaire",
        commit: "{request} : nouveau commit",
        conflict: "{request} : conflit avec sa branche de base",
        merged: "{request} : fusionnée",
        review: "{request} : nouvelle revue",
        unreadable: "{request} : ne peut plus être lue",
        updated: "{request} : modifiée",
    },
    withoutPullRequest: "Inchangées, sans pull request ouverte : {count}",
};

const it: ThreadText = {
    archive: "Archivia",
    cancel: "Annulla",
    chatActions: "Posticipa o archivia questa chat",
    delete: "Elimina",
    hour: "1 ora",
    nextWeek: "Settimana prossima",
    none: "Nessuna",
    pullRequestChange: "Finché la sua pull request non cambia",
    pullRequestsChange: "Finché una delle sue pull request non cambia",
    pullRequestsOfAll: "Finché le loro pull request non cambiano",
    requestTitle: "Pull request",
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
    wakeReasons: {
        checks_failed: "{request}: controlli non riusciti",
        checks_passed: "{request}: controlli superati",
        closed: "{request}: chiusa",
        comment: "{request}: nuovo commento",
        commit: "{request}: nuovo commit",
        conflict: "{request}: conflitto con il branch di base",
        merged: "{request}: unita",
        review: "{request}: nuova revisione",
        unreadable: "{request}: non è più leggibile",
        updated: "{request}: modificata",
    },
    withoutPullRequest: "Lasciate come sono, senza una pull request aperta: {count}",
};

const ja: ThreadText = {
    archive: "アーカイブ",
    cancel: "キャンセル",
    chatActions: "このチャットをスヌーズまたはアーカイブ",
    delete: "削除",
    hour: "1 時間",
    nextWeek: "来週",
    none: "なし",
    pullRequestChange: "プルリクエストに変更があるまで",
    pullRequestsChange: "いずれかのプルリクエストに変更があるまで",
    pullRequestsOfAll: "それぞれのプルリクエストに変更があるまで",
    requestTitle: "プルリクエスト",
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
    wakeReasons: {
        checks_failed: "{request}：チェック失敗",
        checks_passed: "{request}：チェック成功",
        closed: "{request}：クローズ済み",
        comment: "{request}：新しいコメント",
        commit: "{request}：新しいコミット",
        conflict: "{request}：ベースブランチと競合",
        merged: "{request}：マージ済み",
        review: "{request}：新しいレビュー",
        unreadable: "{request}：読み取れなくなりました",
        updated: "{request}：変更あり",
    },
    withoutPullRequest: "オープンなプルリクエストがなく、そのままのチャット：{count}",
};

const pl: ThreadText = {
    archive: "Archiwizuj",
    cancel: "Anuluj",
    chatActions: "Odłóż lub zarchiwizuj ten czat",
    delete: "Usuń",
    hour: "1 godzina",
    nextWeek: "Przyszły tydzień",
    none: "Brak",
    pullRequestChange: "Do zmiany w pull requeście",
    pullRequestsChange: "Do zmiany w którymkolwiek pull requeście",
    pullRequestsOfAll: "Do zmian w ich pull requestach",
    requestTitle: "Pull request",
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
    wakeReasons: {
        checks_failed: "{request}: testy nie powiodły się",
        checks_passed: "{request}: testy zakończone pomyślnie",
        closed: "{request}: zamknięty",
        comment: "{request}: nowy komentarz",
        commit: "{request}: nowy commit",
        conflict: "{request}: konflikt z gałęzią bazową",
        merged: "{request}: scalony",
        review: "{request}: nowa recenzja",
        unreadable: "{request}: nie można go już odczytać",
        updated: "{request}: zmieniony",
    },
    withoutPullRequest: "Bez zmian, bo nie mają otwartego pull requesta: {count}",
};

const pt: ThreadText = {
    archive: "Arquivar",
    cancel: "Cancelar",
    chatActions: "Adiar ou arquivar esta conversa",
    delete: "Eliminar",
    hour: "1 hora",
    nextWeek: "Próxima semana",
    none: "Nenhuma",
    pullRequestChange: "Até o seu pull request mudar",
    pullRequestsChange: "Até um dos seus pull requests mudar",
    pullRequestsOfAll: "Até os seus pull requests mudarem",
    requestTitle: "Pull request",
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
    wakeReasons: {
        checks_failed: "{request}: verificações falharam",
        checks_passed: "{request}: verificações aprovadas",
        closed: "{request}: fechado",
        comment: "{request}: novo comentário",
        commit: "{request}: novo commit",
        conflict: "{request}: conflito com o ramo de base",
        merged: "{request}: fundido",
        review: "{request}: nova revisão",
        unreadable: "{request}: já não pode ser lido",
        updated: "{request}: alterado",
    },
    withoutPullRequest: "Sem alterações, por não terem um pull request aberto: {count}",
};

const zh: ThreadText = {
    archive: "归档",
    cancel: "取消",
    chatActions: "搁置或归档此聊天",
    delete: "删除",
    hour: "1 小时",
    nextWeek: "下周",
    none: "无",
    pullRequestChange: "直到其拉取请求有变化",
    pullRequestsChange: "直到其任一拉取请求有变化",
    pullRequestsOfAll: "直到它们的拉取请求有变化",
    requestTitle: "拉取请求",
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
    wakeReasons: {
        checks_failed: "{request}：检查失败",
        checks_passed: "{request}：检查通过",
        closed: "{request}：已关闭",
        comment: "{request}：新评论",
        commit: "{request}：新提交",
        conflict: "{request}：与基础分支冲突",
        merged: "{request}：已合并",
        review: "{request}：新评审",
        unreadable: "{request}：已无法读取",
        updated: "{request}：有变化",
    },
    withoutPullRequest: "没有打开的拉取请求而保持不变：{count}",
};

const TEXT: Readonly<Record<string, ThreadText>> & { en: ThreadText } = { de, en, es, fr, it, ja, pl, pt, zh };

export const threadText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): ThreadText => pickByLocale(TEXT, locale);

/**
 * The snooze choices every chat has, in the order they are offered; each is also the key of its words. `pullRequestChange` comes after
 * them, for a chat with an open pull request (`open-pull-requests.ts`).
 */
export const SNOOZE_CHOICES: ReadonlyArray<SnoozeChoice> = ["hour", "tomorrow", "nextWeek", "untilWoken"];

/** The words of the choice that waits for a pull request: with several open, the first that changes ends the snooze. */
export const pullRequestChoiceWords = (open: number, text: ThreadText): string => {
    return open === 1 ? text.pullRequestChange : text.pullRequestsChange;
};

/** When a snooze ends, in words: a snooze with no end holds a time that must never be printed. */
export const snoozedWords = (until: SnoozeEnd, text: ThreadText): string => {
    if (until === UNTIL_PULL_REQUEST_CHANGE) {
        return text.pullRequestChange;
    }

    if (isSnoozedWithoutEnd(until)) {
        return text.snoozedNoEnd;
    }

    return fill(text.snoozedUntil, { when: new Date(until).toLocaleString() });
};

/** The same for a chat as it is stored: one that waits for its pull request holds a time too, which is not when it ends. */
export const snoozeLineOf = ({ snoozedUntil, snoozePullRequestSince }: SnoozeColumns, text: ThreadText): string | undefined => {
    if (snoozedUntil === undefined) {
        return undefined;
    }

    return snoozedWords(snoozePullRequestSince === undefined ? snoozedUntil : UNTIL_PULL_REQUEST_CHANGE, text);
};

/** Why the chat came back by itself: the pull request, which a locked chat's row does not name, and what happened to it. */
export const wakeWords = ({ number, reason }: SnoozeWake, text: ThreadText): string =>
    fill(text.wakeReasons[reason], { request: number === undefined ? text.requestTitle : `#${String(number)}` });
