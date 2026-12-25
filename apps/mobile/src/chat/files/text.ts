/** The words of a file in a chat, in the phone's own languages (as `stop-text.ts`). English is the fallback. */
import { pickByLocale } from "@/notifications/approval-category";

const en = {
    blocked: "This image has been flagged for review. It will be visible once approved by a moderator.",
    checking: "Checking image safety",
    expired: "The link to this file has ended. Close the chat and open it again for a new one.",
    failed: "Could not get the file. Check your connection and try again.",
    file: "File",
    image: "Image",
    loading: "Getting the file",
    open: "Open or save",
    pause: "Pause",
    play: "Play",
    transcript: "Transcript",
    unsupported: "This phone cannot open files from here.",
    voiceNote: "Voice note",
    voiceNoteFailed: "The voice note could not be played. Check your connection and try again.",
};

export type FileText = typeof en;

const de: FileText = {
    blocked: "Dieses Bild wurde zur Prüfung markiert. Es wird sichtbar, sobald ein Moderator es freigegeben hat.",
    checking: "Bildsicherheit wird geprüft",
    expired: "Der Link zu dieser Datei ist abgelaufen. Schließe den Chat und öffne ihn erneut, um einen neuen zu erhalten.",
    failed: "Die Datei konnte nicht geladen werden. Prüfe deine Verbindung und versuche es noch einmal.",
    file: "Datei",
    image: "Bild",
    loading: "Datei wird geladen",
    open: "Öffnen oder sichern",
    pause: "Pausieren",
    play: "Abspielen",
    transcript: "Transkript",
    unsupported: "Dieses Telefon kann Dateien von hier nicht öffnen.",
    voiceNote: "Sprachnotiz",
    voiceNoteFailed: "Die Sprachnotiz konnte nicht abgespielt werden. Prüfe deine Verbindung und versuche es noch einmal.",
};

const es: FileText = {
    blocked: "Esta imagen se ha marcado para revisión. Será visible cuando un moderador la apruebe.",
    checking: "Comprobando la seguridad de la imagen",
    expired: "El enlace a este archivo ha caducado. Cierra el chat y vuelve a abrirlo para obtener uno nuevo.",
    failed: "No se pudo obtener el archivo. Comprueba tu conexión e inténtalo de nuevo.",
    file: "Archivo",
    image: "Imagen",
    loading: "Obteniendo el archivo",
    open: "Abrir o guardar",
    pause: "Pausar",
    play: "Reproducir",
    transcript: "Transcripción",
    unsupported: "Este teléfono no puede abrir archivos desde aquí.",
    voiceNote: "Nota de voz",
    voiceNoteFailed: "No se pudo reproducir la nota de voz. Comprueba tu conexión e inténtalo de nuevo.",
};

const fr: FileText = {
    blocked: "Cette image a été signalée pour vérification. Elle sera visible une fois approuvée par un modérateur.",
    checking: "Vérification de la sécurité de l’image",
    expired: "Le lien vers ce fichier a expiré. Fermez la discussion et rouvrez-la pour en obtenir un nouveau.",
    failed: "Impossible de récupérer le fichier. Vérifiez votre connexion et réessayez.",
    file: "Fichier",
    image: "Image",
    loading: "Récupération du fichier",
    open: "Ouvrir ou enregistrer",
    pause: "Pause",
    play: "Lire",
    transcript: "Transcription",
    unsupported: "Ce téléphone ne peut pas ouvrir de fichiers depuis ici.",
    voiceNote: "Note vocale",
    voiceNoteFailed: "Impossible de lire la note vocale. Vérifiez votre connexion et réessayez.",
};

const it: FileText = {
    blocked: "Questa immagine è stata segnalata per la revisione. Sarà visibile dopo l’approvazione di un moderatore.",
    checking: "Verifica della sicurezza dell’immagine",
    expired: "Il link a questo file è scaduto. Chiudi la chat e riaprila per averne uno nuovo.",
    failed: "Impossibile ottenere il file. Controlla la connessione e riprova.",
    file: "File",
    image: "Immagine",
    loading: "Recupero del file",
    open: "Apri o salva",
    pause: "Pausa",
    play: "Riproduci",
    transcript: "Trascrizione",
    unsupported: "Questo telefono non può aprire file da qui.",
    voiceNote: "Nota vocale",
    voiceNoteFailed: "Impossibile riprodurre la nota vocale. Controlla la connessione e riprova.",
};

const ja: FileText = {
    blocked: "この画像はレビュー対象としてフラグが付けられています。モデレーターの承認後に表示されます。",
    checking: "画像の安全性を確認しています",
    expired: "このファイルのリンクは期限切れです。チャットを閉じて開き直すと、新しいリンクを取得できます。",
    failed: "ファイルを取得できませんでした。接続を確認して、もう一度お試しください。",
    file: "ファイル",
    image: "画像",
    loading: "ファイルを取得中",
    open: "開く／保存",
    pause: "一時停止",
    play: "再生",
    transcript: "文字起こし",
    unsupported: "このスマートフォンでは、ここからファイルを開けません。",
    voiceNote: "ボイスメモ",
    voiceNoteFailed: "ボイスメモを再生できませんでした。接続を確認して、もう一度お試しください。",
};

const pl: FileText = {
    blocked: "Ten obraz został oznaczony do przeglądu. Będzie widoczny po zatwierdzeniu przez moderatora.",
    checking: "Sprawdzanie bezpieczeństwa obrazu",
    expired: "Link do tego pliku wygasł. Zamknij czat i otwórz go ponownie, aby uzyskać nowy.",
    failed: "Nie udało się pobrać pliku. Sprawdź połączenie i spróbuj ponownie.",
    file: "Plik",
    image: "Obraz",
    loading: "Pobieranie pliku",
    open: "Otwórz lub zapisz",
    pause: "Pauza",
    play: "Odtwórz",
    transcript: "Transkrypcja",
    unsupported: "Ten telefon nie może otwierać stąd plików.",
    voiceNote: "Notatka głosowa",
    voiceNoteFailed: "Nie udało się odtworzyć notatki głosowej. Sprawdź połączenie i spróbuj ponownie.",
};

const pt: FileText = {
    blocked: "Esta imagem foi sinalizada para revisão. Ficará visível assim que for aprovada por um moderador.",
    checking: "A verificar a segurança da imagem",
    expired: "A ligação para este ficheiro expirou. Feche a conversa e abra-a de novo para obter uma nova.",
    failed: "Não foi possível obter o ficheiro. Verifique a ligação e tente novamente.",
    file: "Ficheiro",
    image: "Imagem",
    loading: "A obter o ficheiro",
    open: "Abrir ou guardar",
    pause: "Pausar",
    play: "Reproduzir",
    transcript: "Transcrição",
    unsupported: "Este telemóvel não consegue abrir ficheiros a partir daqui.",
    voiceNote: "Nota de voz",
    voiceNoteFailed: "Não foi possível reproduzir a nota de voz. Verifique a ligação e tente novamente.",
};

const zh: FileText = {
    blocked: "此图像已被标记待审核。经审核员批准后即可显示。",
    checking: "正在检查图片安全性",
    expired: "此文件的链接已失效。请关闭聊天并重新打开，以获取新的链接。",
    failed: "无法获取文件。请检查网络连接后重试。",
    file: "文件",
    image: "图片",
    loading: "正在获取文件",
    open: "打开或保存",
    pause: "暂停",
    play: "播放",
    transcript: "转写文本",
    unsupported: "此手机无法从这里打开文件。",
    voiceNote: "语音留言",
    voiceNoteFailed: "无法播放语音留言。请检查网络连接后重试。",
};

const TEXT: Readonly<Record<string, FileText>> & { en: FileText } = { de, en, es, fr, it, ja, pl, pt, zh };

export const fileText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): FileText => pickByLocale(TEXT, locale);
