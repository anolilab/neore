/**
 * The words of a project's "Servers and apps" screen, in the phone's own languages (the same locales as the notification texts; the
 * phone has no message catalogue). English is the fallback.
 */
import { pickByLocale } from "@/notifications/approval-category";

const en = {
    all: "Every server and app, including ones I add later",
    description:
        "Choose which of your MCP servers and connected apps the chats in this project can use. This is your own choice, and no one else sees it. It can only narrow what a chat uses.",
    entry: "Servers and apps for this project",
    full: "Too many projects have a choice. Reset it in one first.",
    laterNote: "A server or app you add later is left out until you switch it on here.",
    loadFailed: "Your choice for this project could not be loaded.",
    loading: "Loading...",
    nothingToChoose: "You have no MCP servers or connected apps yet. Chats in this project use none.",
    only: "Only the ones I switch on below",
    rateLimited: "You are doing that too often. Wait a minute and try again.",
    retry: "Try again",
    saveFailed: "The change was not saved. Try again.",
    shared: "Shares its address with another of your servers, so it cannot be chosen on its own. Give it an address of its own to choose it.",
    title: "Servers and apps",
};

/** `off`: what the skills screen says of a skill that is switched off (`skill-choice.ts`). */
export type ToolChoiceText = typeof en & { off?: string };

const de: ToolChoiceText = {
    all: "Jeder Server und jede App, auch später hinzugefügte",
    description:
        "Lege fest, welche deiner MCP-Server und verbundenen Apps die Chats in diesem Projekt nutzen dürfen. Das ist deine eigene Auswahl, niemand sonst sieht sie. Sie kann nur einschränken, was ein Chat nutzt.",
    entry: "Server und Apps für dieses Projekt",
    full: "Zu viele Projekte haben eine Auswahl. Setze sie zuerst in einem zurück.",
    laterNote: "Ein Server oder eine App, die du später hinzufügst, bleibt ausgeschlossen, bis du sie hier einschaltest.",
    loadFailed: "Deine Auswahl für dieses Projekt konnte nicht geladen werden.",
    loading: "Wird geladen...",
    nothingToChoose: "Du hast noch keine MCP-Server oder verbundenen Apps. Chats in diesem Projekt nutzen keine.",
    only: "Nur die, die ich unten einschalte",
    rateLimited: "Das geht zu oft. Warte eine Minute und versuche es erneut.",
    retry: "Erneut versuchen",
    saveFailed: "Die Änderung wurde nicht gespeichert. Versuche es erneut.",
    shared: "Teilt sich die Adresse mit einem anderen deiner Server und kann daher nicht einzeln gewählt werden. Gib ihm eine eigene Adresse, um ihn zu wählen.",
    title: "Server und Apps",
};

const es: ToolChoiceText = {
    all: "Todos los servidores y apps, incluidos los que añada más adelante",
    description:
        "Elige qué servidores MCP y apps conectadas pueden usar los chats de este proyecto. Es tu propia elección y nadie más la ve. Solo puede restringir lo que usa un chat.",
    entry: "Servidores y apps de este proyecto",
    full: "Demasiados proyectos tienen una elección. Restablécela primero en uno.",
    laterNote: "Un servidor o app que añadas más adelante queda excluido hasta que lo actives aquí.",
    loadFailed: "No se pudo cargar tu elección para este proyecto.",
    loading: "Cargando...",
    nothingToChoose: "Aún no tienes servidores MCP ni apps conectadas. Los chats de este proyecto no usan ninguno.",
    only: "Solo los que active abajo",
    rateLimited: "Lo estás haciendo con demasiada frecuencia. Espera un minuto e inténtalo de nuevo.",
    retry: "Reintentar",
    saveFailed: "No se guardó el cambio. Inténtalo de nuevo.",
    shared: "Comparte su dirección con otro de tus servidores, así que no se puede elegir por separado. Dale una dirección propia para elegirlo.",
    title: "Servidores y apps",
};

const fr: ToolChoiceText = {
    all: "Tous les serveurs et apps, y compris ceux que j'ajouterai plus tard",
    description:
        "Choisissez les serveurs MCP et les apps connectées que les chats de ce projet peuvent utiliser. C'est votre propre choix, personne d'autre ne le voit. Il ne peut que restreindre ce qu'un chat utilise.",
    entry: "Serveurs et apps de ce projet",
    full: "Trop de projets ont un choix. Réinitialisez-le d'abord dans l'un d'eux.",
    laterNote: "Un serveur ou une app ajouté plus tard est exclu tant que vous ne l'activez pas ici.",
    loadFailed: "Votre choix pour ce projet n'a pas pu être chargé.",
    loading: "Chargement...",
    nothingToChoose: "Vous n'avez pas encore de serveur MCP ni d'app connectée. Les chats de ce projet n'en utilisent aucun.",
    only: "Seulement ceux que j'active ci-dessous",
    rateLimited: "Vous le faites trop souvent. Attendez une minute et réessayez.",
    retry: "Réessayer",
    saveFailed: "La modification n'a pas été enregistrée. Réessayez.",
    shared: "Partage son adresse avec un autre de vos serveurs, il ne peut donc pas être choisi seul. Donnez-lui sa propre adresse pour le choisir.",
    title: "Serveurs et apps",
};

const it: ToolChoiceText = {
    all: "Tutti i server e le app, anche quelli che aggiungerò in seguito",
    description:
        "Scegli quali dei tuoi server MCP e delle app collegate possono usare le chat di questo progetto. È una scelta tua e nessun altro la vede. Può solo restringere ciò che una chat usa.",
    entry: "Server e app di questo progetto",
    full: "Troppi progetti hanno una scelta. Reimpostala prima in uno.",
    laterNote: "Un server o un'app che aggiungi in seguito resta escluso finché non lo attivi qui.",
    loadFailed: "Non è stato possibile caricare la tua scelta per questo progetto.",
    loading: "Caricamento...",
    nothingToChoose: "Non hai ancora server MCP né app collegate. Le chat di questo progetto non ne usano.",
    only: "Solo quelli che attivo qui sotto",
    rateLimited: "Lo stai facendo troppo spesso. Attendi un minuto e riprova.",
    retry: "Riprova",
    saveFailed: "La modifica non è stata salvata. Riprova.",
    shared: "Condivide l'indirizzo con un altro dei tuoi server, quindi non può essere scelto da solo. Dagli un indirizzo proprio per sceglierlo.",
    title: "Server e app",
};

const ja: ToolChoiceText = {
    all: "すべてのサーバーとアプリ（あとで追加するものも含む）",
    description:
        "このプロジェクトのチャットが使えるMCPサーバーと連携アプリを選びます。これはあなた自身の選択で、ほかの人には見えません。チャットが使うものを絞り込むだけです。",
    entry: "このプロジェクトのサーバーとアプリ",
    full: "選択を持つプロジェクトが多すぎます。先にどれかひとつでリセットしてください。",
    laterNote: "あとで追加したサーバーやアプリは、ここでオンにするまで対象外です。",
    loadFailed: "このプロジェクトの選択を読み込めませんでした。",
    loading: "読み込み中...",
    nothingToChoose: "MCPサーバーも連携アプリもまだありません。このプロジェクトのチャットは何も使いません。",
    only: "下でオンにしたものだけ",
    rateLimited: "操作が多すぎます。1分待ってからもう一度お試しください。",
    retry: "再試行",
    saveFailed: "変更を保存できませんでした。もう一度お試しください。",
    shared: "ほかのサーバーとアドレスが同じため、単独では選べません。専用のアドレスを設定すると選べます。",
    title: "サーバーとアプリ",
};

const pl: ToolChoiceText = {
    all: "Wszystkie serwery i aplikacje, także dodane później",
    description:
        "Wybierz, z których serwerów MCP i połączonych aplikacji mogą korzystać czaty w tym projekcie. To Twój własny wybór i nikt inny go nie widzi. Może tylko zawęzić to, czego używa czat.",
    entry: "Serwery i aplikacje tego projektu",
    full: "Zbyt wiele projektów ma wybór. Najpierw zresetuj go w jednym z nich.",
    laterNote: "Serwer lub aplikacja dodane później są pomijane, dopóki ich tu nie włączysz.",
    loadFailed: "Nie udało się wczytać Twojego wyboru dla tego projektu.",
    loading: "Wczytywanie...",
    nothingToChoose: "Nie masz jeszcze serwerów MCP ani połączonych aplikacji. Czaty w tym projekcie nie używają żadnych.",
    only: "Tylko te, które włączę poniżej",
    rateLimited: "Robisz to zbyt często. Poczekaj minutę i spróbuj ponownie.",
    retry: "Spróbuj ponownie",
    saveFailed: "Zmiana nie została zapisana. Spróbuj ponownie.",
    shared: "Ma ten sam adres co inny z Twoich serwerów, więc nie można go wybrać osobno. Nadaj mu własny adres, aby go wybrać.",
    title: "Serwery i aplikacje",
};

const pt: ToolChoiceText = {
    all: "Todos os servidores e apps, inclusive os que eu adicionar depois",
    description:
        "Escolha quais dos seus servidores MCP e apps conectados os chats deste projeto podem usar. É uma escolha sua e ninguém mais a vê. Ela só pode restringir o que um chat usa.",
    entry: "Servidores e apps deste projeto",
    full: "Projetos demais têm uma escolha. Redefina-a primeiro em um deles.",
    laterNote: "Um servidor ou app que você adicionar depois fica de fora até você ativá-lo aqui.",
    loadFailed: "Não foi possível carregar sua escolha para este projeto.",
    loading: "Carregando...",
    nothingToChoose: "Você ainda não tem servidores MCP nem apps conectados. Os chats deste projeto não usam nenhum.",
    only: "Somente os que eu ativar abaixo",
    rateLimited: "Você está fazendo isso com muita frequência. Espere um minuto e tente novamente.",
    retry: "Tentar novamente",
    saveFailed: "A alteração não foi salva. Tente novamente.",
    shared: "Compartilha o endereço com outro dos seus servidores, então não pode ser escolhido sozinho. Dê a ele um endereço próprio para escolhê-lo.",
    title: "Servidores e apps",
};

const zh: ToolChoiceText = {
    all: "所有服务器和应用，包括之后添加的",
    description: "选择此项目中的聊天可以使用你的哪些 MCP 服务器和已连接的应用。这是你自己的选择，其他人看不到。它只能缩小聊天使用的范围。",
    entry: "此项目的服务器和应用",
    full: "已有选择的项目太多。请先在其中一个项目里重置。",
    laterNote: "之后添加的服务器或应用在你于此处开启之前不会被使用。",
    loadFailed: "无法加载你对此项目的选择。",
    loading: "正在加载...",
    nothingToChoose: "你还没有 MCP 服务器或已连接的应用。此项目中的聊天不会使用任何一个。",
    only: "仅限我在下方开启的",
    rateLimited: "操作过于频繁，请等一分钟后重试。",
    retry: "重试",
    saveFailed: "更改未保存，请重试。",
    shared: "与你的另一个服务器使用相同地址，因此无法单独选择。给它一个独立的地址即可选择。",
    title: "服务器和应用",
};

const TEXT: Readonly<Record<string, ToolChoiceText>> & { en: ToolChoiceText } = { de, en, es, fr, it, ja, pl, pt, zh };

/** The words in the phone's language: the locale's most specific tag that has a table, else English. */
export const toolChoiceText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): ToolChoiceText => pickByLocale(TEXT, locale);

export const TOOL_CHOICE_LOCALES = Object.keys(TEXT);
