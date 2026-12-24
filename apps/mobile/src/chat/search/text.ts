/**
 * The words of the chat search, in the phone's own languages (the same locales as the collection screens; the phone has no message
 * catalogue). English is the fallback. `{query}` and `{count}` are filled by `fill`; a count follows a colon or stands alone, so no language needs a plural form.
 */
import { pickByLocale } from "@/notifications/approval-category";

const en = {
    archived: "Archived",
    clearAll: "Clear all",
    cleared: "Recent searches cleared",
    clearField: "Clear search",
    failed: "The search failed.",
    found: "Chats found: {count}",
    hint: "Finds chats by title and summary.",
    more: "Only the first {count} are shown. Type more to narrow the search.",
    none: "No chats match “{query}”.",
    offline: "You are offline. Search needs a connection.",
    recent: "Recent searches",
    remove: "Remove “{query}” from recent searches",
    removed: "Removed “{query}”",
    searching: "Searching…",
    title: "Search chats",
    tryAgain: "Try again",
    untitled: "Untitled",
};

export type SearchText = typeof en;

const de: SearchText = {
    archived: "Archiviert",
    clearAll: "Alle löschen",
    cleared: "Letzte Suchen gelöscht",
    clearField: "Suche leeren",
    failed: "Die Suche ist fehlgeschlagen.",
    found: "Gefundene Chats: {count}",
    hint: "Findet Chats nach Titel und Zusammenfassung.",
    more: "Nur die ersten {count} werden angezeigt. Gib mehr ein, um die Suche einzugrenzen.",
    none: "Keine Chats passen zu „{query}“.",
    offline: "Du bist offline. Die Suche braucht eine Verbindung.",
    recent: "Letzte Suchen",
    remove: "„{query}“ aus den letzten Suchen entfernen",
    removed: "„{query}“ entfernt",
    searching: "Suche läuft…",
    title: "Chats durchsuchen",
    tryAgain: "Erneut versuchen",
    untitled: "Ohne Titel",
};

const es: SearchText = {
    archived: "Archivado",
    clearAll: "Borrar todo",
    cleared: "Búsquedas recientes borradas",
    clearField: "Borrar búsqueda",
    failed: "La búsqueda ha fallado.",
    found: "Chats encontrados: {count}",
    hint: "Encuentra chats por título y resumen.",
    more: "Solo se muestran los primeros {count}. Escribe más para acotar la búsqueda.",
    none: "Ningún chat coincide con «{query}».",
    offline: "Estás sin conexión. La búsqueda necesita conexión.",
    recent: "Búsquedas recientes",
    remove: "Quitar «{query}» de las búsquedas recientes",
    removed: "Se quitó «{query}»",
    searching: "Buscando…",
    title: "Buscar chats",
    tryAgain: "Reintentar",
    untitled: "Sin título",
};

const fr: SearchText = {
    archived: "Archivé",
    clearAll: "Tout effacer",
    cleared: "Recherches récentes effacées",
    clearField: "Effacer la recherche",
    failed: "La recherche a échoué.",
    found: "Chats trouvés : {count}",
    hint: "Trouve les chats par titre et résumé.",
    more: "Seuls les {count} premiers sont affichés. Précisez votre recherche.",
    none: "Aucun chat ne correspond à « {query} ».",
    offline: "Vous êtes hors ligne. La recherche nécessite une connexion.",
    recent: "Recherches récentes",
    remove: "Retirer « {query} » des recherches récentes",
    removed: "« {query} » retiré",
    searching: "Recherche…",
    title: "Rechercher des chats",
    tryAgain: "Réessayer",
    untitled: "Sans titre",
};

const it: SearchText = {
    archived: "Archiviata",
    clearAll: "Cancella tutto",
    cleared: "Ricerche recenti cancellate",
    clearField: "Cancella ricerca",
    failed: "La ricerca non è riuscita.",
    found: "Chat trovate: {count}",
    hint: "Trova le chat per titolo e riepilogo.",
    more: "Sono mostrate solo le prime {count}. Scrivi altro per restringere la ricerca.",
    none: "Nessuna chat corrisponde a “{query}”.",
    offline: "Sei offline. La ricerca richiede una connessione.",
    recent: "Ricerche recenti",
    remove: "Rimuovi “{query}” dalle ricerche recenti",
    removed: "“{query}” rimossa",
    searching: "Ricerca in corso…",
    title: "Cerca chat",
    tryAgain: "Riprova",
    untitled: "Senza titolo",
};

const ja: SearchText = {
    archived: "アーカイブ済み",
    clearAll: "すべて削除",
    cleared: "最近の検索をすべて削除しました",
    clearField: "検索をクリア",
    failed: "検索に失敗しました。",
    found: "見つかったチャット: {count}",
    hint: "タイトルと要約からチャットを探します。",
    more: "最初の {count} 件のみ表示しています。さらに入力して絞り込んでください。",
    none: "「{query}」に一致するチャットはありません。",
    offline: "オフラインです。検索には接続が必要です。",
    recent: "最近の検索",
    remove: "最近の検索から「{query}」を削除",
    removed: "「{query}」を削除しました",
    searching: "検索中…",
    title: "チャットを検索",
    tryAgain: "もう一度試す",
    untitled: "無題",
};

const pl: SearchText = {
    archived: "Zarchiwizowany",
    clearAll: "Wyczyść wszystko",
    cleared: "Wyczyszczono ostatnie wyszukiwania",
    clearField: "Wyczyść wyszukiwanie",
    failed: "Wyszukiwanie nie powiodło się.",
    found: "Znalezione czaty: {count}",
    hint: "Znajduje czaty po tytule i podsumowaniu.",
    more: "Wyświetlono tylko pierwsze wyniki: {count}. Wpisz więcej, aby zawęzić wyszukiwanie.",
    none: "Żaden czat nie pasuje do „{query}”.",
    offline: "Jesteś offline. Wyszukiwanie wymaga połączenia.",
    recent: "Ostatnie wyszukiwania",
    remove: "Usuń „{query}” z ostatnich wyszukiwań",
    removed: "Usunięto „{query}”",
    searching: "Wyszukiwanie…",
    title: "Szukaj czatów",
    tryAgain: "Spróbuj ponownie",
    untitled: "Bez tytułu",
};

const pt: SearchText = {
    archived: "Arquivado",
    clearAll: "Limpar tudo",
    cleared: "Pesquisas recentes apagadas",
    clearField: "Limpar pesquisa",
    failed: "A pesquisa falhou.",
    found: "Chats encontrados: {count}",
    hint: "Encontra chats por título e resumo.",
    more: "Só os primeiros {count} são mostrados. Digite mais para refinar a pesquisa.",
    none: "Nenhum chat corresponde a “{query}”.",
    offline: "Você está offline. A pesquisa precisa de conexão.",
    recent: "Pesquisas recentes",
    remove: "Remover “{query}” das pesquisas recentes",
    removed: "“{query}” removido",
    searching: "Pesquisando…",
    title: "Pesquisar chats",
    tryAgain: "Tentar de novo",
    untitled: "Sem título",
};

const zh: SearchText = {
    archived: "已归档",
    clearAll: "全部清除",
    cleared: "已清除最近搜索",
    clearField: "清除搜索",
    failed: "搜索失败。",
    found: "找到的对话：{count}",
    hint: "按标题和摘要查找对话。",
    more: "仅显示前 {count} 个。请输入更多内容以缩小范围。",
    none: "没有与“{query}”匹配的对话。",
    offline: "你已离线。搜索需要网络连接。",
    recent: "最近搜索",
    remove: "从最近搜索中移除“{query}”",
    removed: "已移除“{query}”",
    searching: "正在搜索…",
    title: "搜索对话",
    tryAgain: "重试",
    untitled: "无标题",
};

const TEXT = { de, en, es, fr, it, ja, pl, pt, zh };

/** The words in the phone's language: the locale's most specific tag that has a table, else English. */
export const searchText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): SearchText => pickByLocale(TEXT, locale);
