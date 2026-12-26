import type { EmailLocale } from "../locale";
import { BaseEmail, EmailAction, EmailQuiet, EmailText } from "./components/base-email";
import type { Dictionary } from "./components/copy";
import { fill, formatDate, formatDays } from "./components/copy";

/** `{date}` is the day the link stops working; `{duration}` stands in for it when the request has no date. */
interface Words {
    action: string;
    expiresIn: string;
    expiresOn: string;
    preview: string;
    quiet: string;
    subject: string;
    text: string;
    title: string;
}

export const copy: Dictionary<Words> = {
    de: {
        action: "Deine Daten herunterladen",
        expiresIn: "Der Link läuft in {duration} ab.",
        expiresOn: "Der Link läuft am {date} ab.",
        preview: "Dein Datenexport steht zum Download bereit",
        quiet: "Wenn du diesen Export nicht angefordert hast, wende dich bitte sofort an unseren Support.",
        subject: "Dein Datenexport ist bereit",
        text: "Er enthält dein Profil, deine Einstellungen, Chats, Dateimetadaten und Prompts im JSON-Format.",
        title: "Dein Datenexport ist bereit",
    },
    en: {
        action: "Download your data",
        expiresIn: "The link expires in {duration}.",
        expiresOn: "The link expires on {date}.",
        preview: "Your data export is ready to download",
        quiet: "If you did not ask for this export, please contact our support team immediately.",
        subject: "Your data export is ready",
        text: "It has your profile, settings, conversations, file metadata and prompts, in JSON format.",
        title: "Your data export is ready",
    },
    es: {
        action: "Descargar tus datos",
        expiresIn: "El enlace caduca en {duration}.",
        expiresOn: "El enlace caduca el {date}.",
        preview: "Tu exportación de datos está lista para descargar",
        quiet: "Si no solicitaste esta exportación, ponte en contacto con nuestro equipo de soporte de inmediato.",
        subject: "Tu exportación de datos está lista",
        text: "Incluye tu perfil, tu configuración, tus chats, los metadatos de tus archivos y tus prompts, en formato JSON.",
        title: "Tu exportación de datos está lista",
    },
    fr: {
        action: "Télécharger vos données",
        expiresIn: "Le lien expire dans {duration}.",
        expiresOn: "Le lien expire le {date}.",
        preview: "Votre exportation de données est prête à être téléchargée",
        quiet: "Si vous n’avez pas demandé cette exportation, contactez immédiatement notre support.",
        subject: "Votre exportation de données est prête",
        text: "Elle contient votre profil, vos paramètres, vos conversations, les métadonnées de vos fichiers et vos prompts, au format JSON.",
        title: "Votre exportation de données est prête",
    },
    it: {
        action: "Scarica i tuoi dati",
        expiresIn: "Il link scade tra {duration}.",
        expiresOn: "Il link scade in data {date}.",
        preview: "La tua esportazione dei dati è pronta per il download",
        quiet: "Se non hai richiesto questa esportazione, contatta subito la nostra assistenza.",
        subject: "La tua esportazione dei dati è pronta",
        text: "Contiene il tuo profilo, le impostazioni, le conversazioni, i metadati dei file e i prompt, in formato JSON.",
        title: "La tua esportazione dei dati è pronta",
    },
    ja: {
        action: "データをダウンロード",
        expiresIn: "リンクは{duration}で無効になります。",
        expiresOn: "リンクの有効期限は{date}です。",
        preview: "データのエクスポートをダウンロードできます",
        quiet: "このエクスポートに心当たりがない場合は、すぐにサポートまでご連絡ください。",
        subject: "データのエクスポートの準備ができました",
        text: "プロフィール、設定、会話、ファイルのメタデータ、プロンプトが JSON 形式で含まれています。",
        title: "データのエクスポートの準備ができました",
    },
    pl: {
        action: "Pobierz swoje dane",
        expiresIn: "Link wygaśnie za {duration}.",
        expiresOn: "Link wygaśnie {date}.",
        preview: "Twój eksport danych jest gotowy do pobrania",
        quiet: "Jeśli ten eksport nie został zlecony przez Ciebie, od razu skontaktuj się z naszym wsparciem.",
        subject: "Twój eksport danych jest gotowy",
        text: "Zawiera Twój profil, ustawienia, rozmowy, metadane plików i prompty w formacie JSON.",
        title: "Twój eksport danych jest gotowy",
    },
    pt: {
        action: "Baixar seus dados",
        expiresIn: "O link expira em {duration}.",
        expiresOn: "O link expira em {date}.",
        preview: "Sua exportação de dados está pronta para baixar",
        quiet: "Se você não pediu esta exportação, entre em contato com o nosso suporte imediatamente.",
        subject: "Sua exportação de dados está pronta",
        text: "Ela inclui seu perfil, suas configurações, suas conversas, os metadados dos seus arquivos e seus prompts, em formato JSON.",
        title: "Sua exportação de dados está pronta",
    },
    zh: {
        action: "下载你的数据",
        expiresIn: "链接将在 {duration}后失效。",
        expiresOn: "链接将于 {date} 失效。",
        preview: "你的数据导出已可下载",
        quiet: "如果这不是你申请的导出，请立即联系我们的支持团队。",
        subject: "你的数据导出已就绪",
        text: "其中包含你的个人资料、设置、对话、文件元数据和提示词，格式为 JSON。",
        title: "你的数据导出已就绪",
    },
};

export const subject = (locale: EmailLocale): string => copy[locale].subject;

/** Days the link lasts when the request records no date. */
const FALLBACK_DAYS = 7;

interface DataExportReadyEmailProps {
    downloadUrl: string;
    /** When the link stops working, in milliseconds. Left out: the usual week. */
    expiresAt?: number;
    locale: EmailLocale;
}

const DataExportReadyEmail = ({ downloadUrl, expiresAt, locale }: DataExportReadyEmailProps) => {
    const words = copy[locale];

    return (
        <BaseEmail locale={locale} previewText={words.preview} title={words.title}>
            <EmailText>{words.text}</EmailText>
            <EmailText>
                {expiresAt === undefined
                    ? fill(words.expiresIn, { duration: <strong>{formatDays(locale, FALLBACK_DAYS)}</strong> })
                    : fill(words.expiresOn, { date: <strong>{formatDate(locale, expiresAt)}</strong> })}
            </EmailText>
            <EmailAction href={downloadUrl} locale={locale}>
                {words.action}
            </EmailAction>
            <EmailQuiet>{words.quiet}</EmailQuiet>
        </BaseEmail>
    );
};

export default DataExportReadyEmail;
