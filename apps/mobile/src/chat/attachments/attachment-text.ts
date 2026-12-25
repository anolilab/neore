/**
 * The words of a message's files, in the phone's own languages (as `chat/stop-text.ts`). English is the fallback. `{name}`,
 * `{size}` and `{count}` are filled by `fill` (`collections/text.ts`).
 */
import { fill } from "@/chat/collections/text";
import { pickByLocale } from "@/notifications/approval-category";

import type { RefusedFile } from "./file-rules";

const en = {
    cancel: "Cancel upload",
    canceled: "Upload canceled. Nothing was sent.",
    empty: "{name}: the file is empty.",
    failed: "Did not upload. Press Send to try again.",
    files: "Files for this message",
    notAdded: "Some files were not added",
    refused: "The server did not take this file. Remove it to send.",
    remove: "Remove",
    removed: "{name} removed",
    removeFile: "Remove {name}",
    tooLarge: "{name}: larger than {size} MB.",
    tooMany: "{name}: a message takes at most {count} files.",
    unreadable: "{name}: the file could not be read.",
    unsupported: "{name}: this type of file cannot be sent.",
    uploadFailed: "Not sent. A file did not upload.",
    uploading: "Uploading files…",
};

export type AttachmentText = typeof en;

const de: AttachmentText = {
    cancel: "Hochladen abbrechen",
    canceled: "Hochladen abgebrochen. Es wurde nichts gesendet.",
    empty: "{name}: Die Datei ist leer.",
    failed: "Nicht hochgeladen. Tippe auf „Send“, um es noch einmal zu versuchen.",
    files: "Dateien für diese Nachricht",
    notAdded: "Einige Dateien wurden nicht hinzugefügt",
    refused: "Der Server hat diese Datei nicht angenommen. Entferne sie, um zu senden.",
    remove: "Entfernen",
    removed: "{name} entfernt",
    removeFile: "{name} entfernen",
    tooLarge: "{name}: größer als {size} MB.",
    tooMany: "{name}: Eine Nachricht kann höchstens {count} Dateien enthalten.",
    unreadable: "{name}: Die Datei konnte nicht gelesen werden.",
    unsupported: "{name}: Dieser Dateityp kann nicht gesendet werden.",
    uploadFailed: "Nicht gesendet. Eine Datei wurde nicht hochgeladen.",
    uploading: "Dateien werden hochgeladen …",
};

const es: AttachmentText = {
    cancel: "Cancelar subida",
    canceled: "Subida cancelada. No se ha enviado nada.",
    empty: "{name}: el archivo está vacío.",
    failed: "No se subió. Pulsa “Send” para intentarlo de nuevo.",
    files: "Archivos de este mensaje",
    notAdded: "No se añadieron algunos archivos",
    refused: "El servidor no aceptó este archivo. Quítalo para enviar.",
    remove: "Quitar",
    removed: "{name} quitado",
    removeFile: "Quitar {name}",
    tooLarge: "{name}: supera los {size} MB.",
    tooMany: "{name}: un mensaje admite como máximo {count} archivos.",
    unreadable: "{name}: no se pudo leer el archivo.",
    unsupported: "{name}: este tipo de archivo no se puede enviar.",
    uploadFailed: "No se envió. Un archivo no se subió.",
    uploading: "Subiendo archivos…",
};

const fr: AttachmentText = {
    cancel: "Annuler l’importation",
    canceled: "Importation annulée. Rien n’a été envoyé.",
    empty: "{name} : le fichier est vide.",
    failed: "Non importé. Appuyez sur « Send » pour réessayer.",
    files: "Fichiers de ce message",
    notAdded: "Certains fichiers n’ont pas été ajoutés",
    refused: "Le serveur n’a pas accepté ce fichier. Retirez-le pour envoyer.",
    remove: "Retirer",
    removed: "{name} retiré",
    removeFile: "Retirer {name}",
    tooLarge: "{name} : dépasse {size} Mo.",
    tooMany: "{name} : un message accepte au maximum {count} fichiers.",
    unreadable: "{name} : le fichier n’a pas pu être lu.",
    unsupported: "{name} : ce type de fichier ne peut pas être envoyé.",
    uploadFailed: "Non envoyé. Un fichier n’a pas été importé.",
    uploading: "Importation des fichiers…",
};

const it: AttachmentText = {
    cancel: "Annulla caricamento",
    canceled: "Caricamento annullato. Non è stato inviato nulla.",
    empty: "{name}: il file è vuoto.",
    failed: "Non caricato. Premi “Send” per riprovare.",
    files: "File di questo messaggio",
    notAdded: "Alcuni file non sono stati aggiunti",
    refused: "Il server non ha accettato questo file. Rimuovilo per inviare.",
    remove: "Rimuovi",
    removed: "{name} rimosso",
    removeFile: "Rimuovi {name}",
    tooLarge: "{name}: supera {size} MB.",
    tooMany: "{name}: un messaggio accetta al massimo {count} file.",
    unreadable: "{name}: impossibile leggere il file.",
    unsupported: "{name}: questo tipo di file non può essere inviato.",
    uploadFailed: "Non inviato. Un file non è stato caricato.",
    uploading: "Caricamento dei file…",
};

const ja: AttachmentText = {
    cancel: "アップロードを中止",
    canceled: "アップロードを中止しました。何も送信されていません。",
    empty: "{name}: ファイルが空です。",
    failed: "アップロードできませんでした。「Send」を押してもう一度お試しください。",
    files: "このメッセージのファイル",
    notAdded: "一部のファイルを追加できませんでした",
    refused: "サーバーがこのファイルを受け付けませんでした。送信するには削除してください。",
    remove: "削除",
    removed: "{name} を削除しました",
    removeFile: "{name} を削除",
    tooLarge: "{name}: {size} MB を超えています。",
    tooMany: "{name}: 1 件のメッセージに添付できるファイルは {count} 個までです。",
    unreadable: "{name}: ファイルを読み取れませんでした。",
    unsupported: "{name}: この種類のファイルは送信できません。",
    uploadFailed: "送信していません。アップロードできなかったファイルがあります。",
    uploading: "ファイルをアップロード中…",
};

const pl: AttachmentText = {
    cancel: "Anuluj przesyłanie",
    canceled: "Przesyłanie anulowane. Nic nie wysłano.",
    empty: "{name}: plik jest pusty.",
    failed: "Nie przesłano. Naciśnij „Send”, aby spróbować ponownie.",
    files: "Pliki tej wiadomości",
    notAdded: "Nie dodano niektórych plików",
    refused: "Serwer nie przyjął tego pliku. Usuń go, aby wysłać.",
    remove: "Usuń",
    removed: "Usunięto {name}",
    removeFile: "Usuń {name}",
    tooLarge: "{name}: większy niż {size} MB.",
    tooMany: "{name}: limit plików w wiadomości: {count}.",
    unreadable: "{name}: nie udało się odczytać pliku.",
    unsupported: "{name}: tego typu pliku nie można wysłać.",
    uploadFailed: "Nie wysłano. Jeden z plików nie został przesłany.",
    uploading: "Przesyłanie plików…",
};

const pt: AttachmentText = {
    cancel: "Cancelar carregamento",
    canceled: "Carregamento cancelado. Nada foi enviado.",
    empty: "{name}: o ficheiro está vazio.",
    failed: "Não foi carregado. Toque em “Send” para tentar novamente.",
    files: "Ficheiros desta mensagem",
    notAdded: "Alguns ficheiros não foram adicionados",
    refused: "O servidor não aceitou este ficheiro. Remova-o para enviar.",
    remove: "Remover",
    removed: "{name} removido",
    removeFile: "Remover {name}",
    tooLarge: "{name}: maior do que {size} MB.",
    tooMany: "{name}: uma mensagem aceita no máximo {count} ficheiros.",
    unreadable: "{name}: não foi possível ler o ficheiro.",
    unsupported: "{name}: este tipo de ficheiro não pode ser enviado.",
    uploadFailed: "Não foi enviado. Um ficheiro não foi carregado.",
    uploading: "A carregar ficheiros…",
};

const zh: AttachmentText = {
    cancel: "取消上传",
    canceled: "已取消上传，未发送任何内容。",
    empty: "{name}：文件为空。",
    failed: "未上传。请点按“Send”重试。",
    files: "此消息的文件",
    notAdded: "部分文件未添加",
    refused: "服务器未接受此文件。请移除后再发送。",
    remove: "移除",
    removed: "已移除 {name}",
    removeFile: "移除 {name}",
    tooLarge: "{name}：超过 {size} MB。",
    tooMany: "{name}：一条消息最多可附加 {count} 个文件。",
    unreadable: "{name}：无法读取文件。",
    unsupported: "{name}：无法发送此类型的文件。",
    uploadFailed: "未发送。有文件未能上传。",
    uploading: "正在上传文件…",
};

const TEXT: Readonly<Record<string, AttachmentText>> & { en: AttachmentText } = { de, en, es, fr, it, ja, pl, pt, zh };

export const attachmentText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): AttachmentText => pickByLocale(TEXT, locale);

/** Why a file was not added, in one line that names it. */
export const refusalText = (file: RefusedFile, maxFiles: number, text: AttachmentText = attachmentText()): string => {
    const { name } = file;

    switch (file.reason) {
        case "empty": {
            return fill(text.empty, { name });
        }
        case "tooLarge": {
            return fill(text.tooLarge, { name, size: file.maxMegabytes });
        }
        case "tooMany": {
            return fill(text.tooMany, { count: maxFiles, name });
        }
        case "unreadable": {
            return fill(text.unreadable, { name });
        }
        default: {
            return fill(text.unsupported, { name });
        }
    }
};
