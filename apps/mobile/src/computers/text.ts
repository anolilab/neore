/** The words of the screen that starts an agent on a computer, in the phone's own languages (as `stop-text.ts`). English is the fallback. */
import { pickByLocale } from "@/notifications/approval-category";

const en = {
    entry: "Start an agent on your computer",
    failed: "Could not load your computers. Check your connection and try again.",
    inProject: "In project {project}",
    loading: "Looking for your computers",
    noAgent: "No coding agent is approved on your online computers. Approve one in the Neore desktop app.",
    noComputer: "No paired computer is online. Agents run on your own computer: open Neore there, or pair one in the desktop app.",
    noProject: "This computer is limited to projects that are not available to you.",
    start: "Start {agent} in {folder}",
    startFailed: "The agent could not be started on that computer.",
    starting: "Starting",
    title: "Your computers",
    unconfirmed: "It is not known whether the agent started. Press again to find out: no second agent is started.",
    update: "Neore there is out of date. Update it to start an agent.",
};

export type ComputersText = typeof en;

const de: ComputersText = {
    entry: "Agenten auf deinem Computer starten",
    failed: "Deine Computer konnten nicht geladen werden. Prüfe deine Verbindung und versuche es noch einmal.",
    inProject: "Im Projekt {project}",
    loading: "Deine Computer werden gesucht",
    noAgent: "Auf deinen verbundenen Computern ist kein Agent freigegeben. Gib einen in der Neore-Desktop-App frei.",
    noComputer: "Kein gekoppelter Computer ist online. Agenten laufen auf deinem eigenen Computer: Öffne Neore dort oder kopple einen in der Desktop-App.",
    noProject: "Dieser Computer ist auf Projekte beschränkt, die dir nicht zur Verfügung stehen.",
    start: "{agent} in {folder} starten",
    startFailed: "Der Agent konnte auf diesem Computer nicht gestartet werden.",
    starting: "Wird gestartet",
    title: "Deine Computer",
    unconfirmed: "Es ist nicht bekannt, ob der Agent gestartet ist. Tippe noch einmal, um es herauszufinden: Es wird kein zweiter Agent gestartet.",
    update: "Neore ist dort veraltet. Aktualisiere es, um einen Agenten zu starten.",
};

const es: ComputersText = {
    entry: "Iniciar un agente en tu ordenador",
    failed: "No se pudieron cargar tus ordenadores. Comprueba tu conexión e inténtalo de nuevo.",
    inProject: "En el proyecto {project}",
    loading: "Buscando tus ordenadores",
    noAgent: "No hay ningún agente aprobado en tus ordenadores conectados. Aprueba uno en la aplicación de escritorio de Neore.",
    noComputer: "No hay ningún ordenador vinculado en línea. Los agentes se ejecutan en tu propio ordenador: abre Neore en él o vincula uno en la aplicación de escritorio.",
    noProject: "Este ordenador está limitado a proyectos que no están disponibles para ti.",
    start: "Iniciar {agent} en {folder}",
    startFailed: "No se pudo iniciar el agente en ese ordenador.",
    starting: "Iniciando",
    title: "Tus ordenadores",
    unconfirmed: "No se sabe si el agente se ha iniciado. Vuelve a pulsar para averiguarlo: no se inicia un segundo agente.",
    update: "Neore está desactualizado allí. Actualízalo para iniciar un agente.",
};

const fr: ComputersText = {
    entry: "Démarrer un agent sur votre ordinateur",
    failed: "Impossible de charger vos ordinateurs. Vérifiez votre connexion et réessayez.",
    inProject: "Dans le projet {project}",
    loading: "Recherche de vos ordinateurs",
    noAgent: "Aucun agent n’est approuvé sur vos ordinateurs en ligne. Approuvez-en un dans l’application de bureau Neore.",
    noComputer: "Aucun ordinateur associé n’est en ligne. Les agents s’exécutent sur votre propre ordinateur : ouvrez-y Neore ou associez-en un dans l’application de bureau.",
    noProject: "Cet ordinateur est limité à des projets qui ne vous sont pas accessibles.",
    start: "Démarrer {agent} dans {folder}",
    startFailed: "L’agent n’a pas pu être démarré sur cet ordinateur.",
    starting: "Démarrage",
    title: "Vos ordinateurs",
    unconfirmed: "On ne sait pas si l’agent a démarré. Touchez de nouveau pour le savoir : aucun second agent n’est lancé.",
    update: "Neore n’y est pas à jour. Mettez-le à jour pour démarrer un agent.",
};

const it: ComputersText = {
    entry: "Avvia un agente sul computer",
    failed: "Impossibile caricare i computer. Controlla la connessione e riprova.",
    inProject: "Nel progetto {project}",
    loading: "Ricerca dei computer",
    noAgent: "Nessun agente è approvato sui computer online. Approvane uno nell’app desktop di Neore.",
    noComputer: "Nessun computer associato è online. Gli agenti vengono eseguiti sul tuo computer: apri Neore lì o associane uno nell’app desktop.",
    noProject: "Questo computer è limitato a progetti che non sono disponibili per te.",
    start: "Avvia {agent} in {folder}",
    startFailed: "Impossibile avviare l’agente su quel computer.",
    starting: "Avvio in corso",
    title: "I tuoi computer",
    unconfirmed: "Non è noto se l’agente sia stato avviato. Tocca di nuovo per scoprirlo: non viene avviato un secondo agente.",
    update: "Neore lì non è aggiornato. Aggiornalo per avviare un agente.",
};

const ja: ComputersText = {
    entry: "コンピューターでエージェントを開始",
    failed: "コンピューターを読み込めませんでした。接続を確認して、もう一度お試しください。",
    inProject: "プロジェクト：{project}",
    loading: "コンピューターを探しています",
    noAgent: "オンラインのコンピューターで許可されたエージェントがありません。Neore デスクトップアプリで許可してください。",
    noComputer: "ペアリング済みのコンピューターがオンラインではありません。エージェントは自分のコンピューターで動作します。そこで Neore を開くか、デスクトップアプリでペアリングしてください。",
    noProject: "このコンピューターは、あなたが利用できないプロジェクトに限定されています。",
    start: "{folder} で {agent} を開始",
    startFailed: "そのコンピューターでエージェントを開始できませんでした。",
    starting: "開始しています",
    title: "コンピューター",
    unconfirmed: "エージェントが開始されたかどうかを確認できません。もう一度押すと確認できます。2 つ目のエージェントは開始されません。",
    update: "そのコンピューターの Neore が古くなっています。更新するとエージェントを開始できます。",
};

const pl: ComputersText = {
    entry: "Uruchom agenta na komputerze",
    failed: "Nie udało się wczytać komputerów. Sprawdź połączenie i spróbuj ponownie.",
    inProject: "W projekcie {project}",
    loading: "Szukanie komputerów",
    noAgent: "Na komputerach online nie zatwierdzono żadnego agenta. Zatwierdź go w aplikacji Neore na komputerze.",
    noComputer: "Żaden sparowany komputer nie jest online. Agenci działają na Twoim komputerze: otwórz na nim Neore albo sparuj komputer w aplikacji na komputer.",
    noProject: "Ten komputer jest ograniczony do projektów, które nie są dla Ciebie dostępne.",
    start: "Uruchom {agent} w {folder}",
    startFailed: "Nie udało się uruchomić agenta na tym komputerze.",
    starting: "Uruchamianie",
    title: "Twoje komputery",
    unconfirmed: "Nie wiadomo, czy agent został uruchomiony. Naciśnij ponownie, aby to sprawdzić: drugi agent nie zostanie uruchomiony.",
    update: "Neore jest tam nieaktualne. Zaktualizuj je, aby uruchomić agenta.",
};

const pt: ComputersText = {
    entry: "Iniciar um agente no computador",
    failed: "Não foi possível carregar os computadores. Verifique a ligação e tente novamente.",
    inProject: "No projeto {project}",
    loading: "A procurar os computadores",
    noAgent: "Nenhum agente está aprovado nos computadores online. Aprove um na aplicação de secretária do Neore.",
    noComputer: "Nenhum computador emparelhado está online. Os agentes são executados no seu computador: abra lá o Neore ou emparelhe um na aplicação de secretária.",
    noProject: "Este computador está limitado a projetos que não estão disponíveis para si.",
    start: "Iniciar {agent} em {folder}",
    startFailed: "Não foi possível iniciar o agente nesse computador.",
    starting: "A iniciar",
    title: "Os seus computadores",
    unconfirmed: "Não se sabe se o agente foi iniciado. Toque novamente para saber: não é iniciado um segundo agente.",
    update: "O Neore está desatualizado nesse computador. Atualize-o para iniciar um agente.",
};

const zh: ComputersText = {
    entry: "在电脑上启动代理",
    failed: "无法加载你的电脑。请检查网络连接后重试。",
    inProject: "在项目 {project} 中",
    loading: "正在查找你的电脑",
    noAgent: "你的在线电脑上没有获准的代理。请在 Neore 桌面应用中批准一个。",
    noComputer: "没有已配对的电脑在线。代理在你自己的电脑上运行：请在电脑上打开 Neore，或在桌面应用中配对一台。",
    noProject: "这台电脑仅限你无法使用的项目。",
    start: "在 {folder} 中启动 {agent}",
    startFailed: "无法在该电脑上启动代理。",
    starting: "正在启动",
    title: "你的电脑",
    unconfirmed: "尚不清楚代理是否已启动。再按一次即可确认：不会启动第二个代理。",
    update: "那台电脑上的 Neore 版本过旧。请更新后再启动代理。",
};

const TEXT: Readonly<Record<string, ComputersText>> & { en: ComputersText } = { de, en, es, fr, it, ja, pl, pt, zh };

export const computersText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): ComputersText => pickByLocale(TEXT, locale);
