/**
 * The words of the changes a coding agent's reply made, in the phone's own languages (the phone has no message catalogue). English is the
 * fallback. A count follows a colon, never a plural phrase. `{…}` is filled by `fill`.
 */
import { pickByLocale } from "@/notifications/approval-category";

const en = {
    cut: "… {count} more characters not shown",
    failed: "The diff could not be loaded.",
    filesChanged: "Files changed: {count}",
    gone: "Open the diff again from its chat.",
    lineCounts: "Added lines: {added}, removed lines: {removed}",
    loading: "Loading the diff…",
    noLines: "No lines of this file were kept.",
    none: "No diff was kept for this reply.",
    offline: "You are offline. The diff loads when you are connected again.",
    refused: "This diff can no longer be read.",
    retry: "Try again",
    showAll: "Show all files: {count}",
    title: "Changes",
    tooLarge: "The diff was too large to keep.",
    unsupported: "The server cannot show this diff yet. Try again later.",
};

export type AgentChangesText = typeof en;

const de: AgentChangesText = {
    cut: "… {count} weitere Zeichen nicht angezeigt",
    failed: "Der Diff konnte nicht geladen werden.",
    filesChanged: "Geänderte Dateien: {count}",
    gone: "Öffne den Diff noch einmal in seinem Chat.",
    lineCounts: "Hinzugefügte Zeilen: {added}, entfernte Zeilen: {removed}",
    loading: "Diff wird geladen…",
    noLines: "Von dieser Datei wurden keine Zeilen aufbewahrt.",
    none: "Zu dieser Antwort wurde kein Diff aufbewahrt.",
    offline: "Du bist offline. Der Diff wird geladen, sobald du wieder verbunden bist.",
    refused: "Dieser Diff kann nicht mehr gelesen werden.",
    retry: "Erneut versuchen",
    showAll: "Alle Dateien anzeigen: {count}",
    title: "Änderungen",
    tooLarge: "Der Diff war zu groß, um ihn aufzubewahren.",
    unsupported: "Der Server kann diesen Diff noch nicht anzeigen. Versuche es später noch einmal.",
};

const es: AgentChangesText = {
    cut: "… {count} caracteres más sin mostrar",
    failed: "No se pudo cargar el diff.",
    filesChanged: "Archivos modificados: {count}",
    gone: "Vuelve a abrir el diff desde su chat.",
    lineCounts: "Líneas añadidas: {added}, líneas eliminadas: {removed}",
    loading: "Cargando el diff…",
    noLines: "No se conservó ninguna línea de este archivo.",
    none: "No se conservó ningún diff de esta respuesta.",
    offline: "No tienes conexión. El diff se cargará cuando vuelvas a conectarte.",
    refused: "Este diff ya no se puede leer.",
    retry: "Reintentar",
    showAll: "Mostrar todos los archivos: {count}",
    title: "Cambios",
    tooLarge: "El diff era demasiado grande para conservarlo.",
    unsupported: "El servidor aún no puede mostrar este diff. Inténtalo más tarde.",
};

const fr: AgentChangesText = {
    cut: "… {count} caractères de plus non affichés",
    failed: "Impossible de charger le diff.",
    filesChanged: "Fichiers modifiés : {count}",
    gone: "Rouvrez le diff depuis sa conversation.",
    lineCounts: "Lignes ajoutées : {added}, lignes supprimées : {removed}",
    loading: "Chargement du diff…",
    noLines: "Aucune ligne de ce fichier n’a été conservée.",
    none: "Aucun diff n’a été conservé pour cette réponse.",
    offline: "Vous êtes hors ligne. Le diff se chargera dès que vous serez reconnecté.",
    refused: "Ce diff ne peut plus être lu.",
    retry: "Réessayer",
    showAll: "Afficher tous les fichiers : {count}",
    title: "Modifications",
    tooLarge: "Le diff était trop volumineux pour être conservé.",
    unsupported: "Le serveur ne peut pas encore afficher ce diff. Réessayez plus tard.",
};

const it: AgentChangesText = {
    cut: "… altri {count} caratteri non mostrati",
    failed: "Impossibile caricare il diff.",
    filesChanged: "File modificati: {count}",
    gone: "Riapri il diff dalla sua chat.",
    lineCounts: "Righe aggiunte: {added}, righe rimosse: {removed}",
    loading: "Caricamento del diff…",
    noLines: "Nessuna riga di questo file è stata conservata.",
    none: "Nessun diff è stato conservato per questa risposta.",
    offline: "Sei offline. Il diff verrà caricato quando sarai di nuovo connesso.",
    refused: "Questo diff non può più essere letto.",
    retry: "Riprova",
    showAll: "Mostra tutti i file: {count}",
    title: "Modifiche",
    tooLarge: "Il diff era troppo grande per essere conservato.",
    unsupported: "Il server non può ancora mostrare questo diff. Riprova più tardi.",
};

const ja: AgentChangesText = {
    cut: "… 残り {count} 文字は表示されていません",
    failed: "差分を読み込めませんでした。",
    filesChanged: "変更されたファイル: {count}",
    gone: "チャットから差分をもう一度開いてください。",
    lineCounts: "追加された行: {added}、削除された行: {removed}",
    loading: "差分を読み込んでいます…",
    noLines: "このファイルの行は保存されていません。",
    none: "この返信の差分は保存されていません。",
    offline: "オフラインです。再接続すると差分が読み込まれます。",
    refused: "この差分はもう読めません。",
    retry: "再試行",
    showAll: "すべてのファイルを表示: {count}",
    title: "変更",
    tooLarge: "差分が大きすぎるため保存されていません。",
    unsupported: "サーバーはまだこの差分を表示できません。後でもう一度お試しください。",
};

const pl: AgentChangesText = {
    cut: "… niepokazane znaki: {count}",
    failed: "Nie udało się wczytać różnic.",
    filesChanged: "Zmienione pliki: {count}",
    gone: "Otwórz różnice ponownie z czatu.",
    lineCounts: "Dodane wiersze: {added}, usunięte wiersze: {removed}",
    loading: "Wczytywanie różnic…",
    noLines: "Nie zachowano żadnych wierszy tego pliku.",
    none: "Nie zachowano różnic dla tej odpowiedzi.",
    offline: "Jesteś offline. Różnice wczytają się po ponownym połączeniu.",
    refused: "Tych różnic nie można już odczytać.",
    retry: "Spróbuj ponownie",
    showAll: "Pokaż wszystkie pliki: {count}",
    title: "Zmiany",
    tooLarge: "Różnice były zbyt duże, aby je zachować.",
    unsupported: "Serwer nie może jeszcze pokazać tych różnic. Spróbuj ponownie później.",
};

const pt: AgentChangesText = {
    cut: "… mais {count} caracteres não exibidos",
    failed: "Não foi possível carregar o diff.",
    filesChanged: "Arquivos alterados: {count}",
    gone: "Abra o diff novamente a partir do chat.",
    lineCounts: "Linhas adicionadas: {added}, linhas removidas: {removed}",
    loading: "Carregando o diff…",
    noLines: "Nenhuma linha deste arquivo foi guardada.",
    none: "Nenhum diff foi guardado para esta resposta.",
    offline: "Você está offline. O diff será carregado quando você se reconectar.",
    refused: "Este diff não pode mais ser lido.",
    retry: "Tentar novamente",
    showAll: "Mostrar todos os arquivos: {count}",
    title: "Alterações",
    tooLarge: "O diff era grande demais para ser guardado.",
    unsupported: "O servidor ainda não consegue mostrar este diff. Tente novamente mais tarde.",
};

const zh: AgentChangesText = {
    cut: "… 还有 {count} 个字符未显示",
    failed: "无法加载差异。",
    filesChanged: "已更改的文件：{count}",
    gone: "请从聊天中重新打开差异。",
    lineCounts: "新增行：{added}，删除行：{removed}",
    loading: "正在加载差异…",
    noLines: "未保留此文件的任何行。",
    none: "未保留此回复的差异。",
    offline: "你已离线。重新连接后将加载差异。",
    refused: "此差异已无法读取。",
    retry: "重试",
    showAll: "显示所有文件：{count}",
    title: "更改",
    tooLarge: "差异过大，未予保留。",
    unsupported: "服务器暂时无法显示此差异。请稍后再试。",
};

export const agentChangesText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): AgentChangesText =>
    pickByLocale({ de, en, es, fr, it, ja, pl, pt, zh }, locale);
