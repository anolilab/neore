import type { ReactElement } from "react";

import type { EmailLocale } from "../locale";
import { BaseEmail, EmailQuiet, EmailText } from "./components/base-email";
import type { Dictionary } from "./components/copy";
import { fill } from "./components/copy";
import { classes, styles } from "./components/styles";

/** `{email}` is the address of the data protection officer. */
interface Words {
    erased: string;
    final: string;
    list: [string, string, string, string, string];
    listIntro: string;
    quiet: string;
    title: string;
}

export const copy: Dictionary<Words> = {
    de: {
        erased: "Dein Konto und alle damit verbundenen personenbezogenen Daten wurden auf deinen Wunsch und gemäß Art. 17 DSGVO (Recht auf Löschung) endgültig aus unseren Systemen gelöscht.",
        final: "Das lässt sich nicht rückgängig machen. Um Neore wieder zu nutzen, erstelle ein neues Konto.",
        list: [
            "Dein Profil und deine Kontoinformationen",
            "Alle Chats und Nachrichten",
            "Hochgeladene Dateien und Ordner",
            "Gespeicherte Prompts und Einstellungen",
            "Nutzungsverlauf und Analysedaten",
        ],
        listIntro: "Folgende Daten wurden entfernt:",
        quiet: "Bei Fragen wende dich an unseren Datenschutzbeauftragten unter {email}.",
        title: "Dein Konto wurde gelöscht",
    },
    en: {
        erased: "Your account and all associated personal data have been permanently deleted from our systems in accordance with your request and GDPR Article 17 (Right to Erasure).",
        final: "This cannot be undone. To use Neore again, create a new account.",
        list: [
            "Your profile and account information",
            "All conversations and messages",
            "Uploaded files and folders",
            "Saved prompts and preferences",
            "Usage history and analytics data",
        ],
        listIntro: "The following data has been removed:",
        quiet: "If you have any questions, please contact our Data Protection Officer at {email}.",
        title: "Your account has been deleted",
    },
    es: {
        erased: "Tu cuenta y todos los datos personales asociados se han eliminado de forma permanente de nuestros sistemas, según tu solicitud y el artículo 17 del RGPD (derecho de supresión).",
        final: "Esto no se puede deshacer. Para volver a usar Neore, crea una cuenta nueva.",
        list: [
            "Tu perfil y la información de tu cuenta",
            "Todos los chats y mensajes",
            "Los archivos y carpetas subidos",
            "Los prompts y ajustes guardados",
            "El historial de uso y los datos analíticos",
        ],
        listIntro: "Se han eliminado los siguientes datos:",
        quiet: "Si tienes preguntas, escribe a nuestro delegado de protección de datos en {email}.",
        title: "Tu cuenta se ha eliminado",
    },
    fr: {
        erased: "Votre compte et toutes les données personnelles associées ont été définitivement supprimés de nos systèmes, conformément à votre demande et à l’article 17 du RGPD (droit à l’effacement).",
        final: "Cette action est irréversible. Pour utiliser de nouveau Neore, créez un nouveau compte.",
        list: [
            "Votre profil et les informations de votre compte",
            "Toutes les conversations et tous les messages",
            "Les fichiers et dossiers importés",
            "Les prompts et préférences enregistrés",
            "L’historique d’utilisation et les données d’analyse",
        ],
        listIntro: "Les données suivantes ont été supprimées\u{A0}:",
        quiet: "Pour toute question, contactez notre délégué à la protection des données à l’adresse {email}.",
        title: "Votre compte a été supprimé",
    },
    it: {
        erased: "Il tuo account e tutti i dati personali associati sono stati eliminati in modo definitivo dai nostri sistemi, come da tua richiesta e ai sensi dell’art. 17 del GDPR (diritto alla cancellazione).",
        final: "L’operazione non si può annullare. Per usare di nuovo Neore, crea un nuovo account.",
        list: [
            "Il tuo profilo e le informazioni dell’account",
            "Tutte le conversazioni e i messaggi",
            "I file e le cartelle caricati",
            "I prompt e le preferenze salvati",
            "La cronologia di utilizzo e i dati analitici",
        ],
        listIntro: "Sono stati rimossi i seguenti dati:",
        quiet: "Per qualsiasi domanda, scrivi al nostro responsabile della protezione dei dati all’indirizzo {email}.",
        title: "Il tuo account è stato eliminato",
    },
    ja: {
        erased: "ご依頼に基づき、GDPR 第 17 条（消去権）に従って、アカウントと関連するすべての個人データを当社のシステムから完全に削除しました。",
        final: "この操作は元に戻せません。Neore をもう一度使うには、新しいアカウントを作成してください。",
        list: [
            "プロフィールとアカウント情報",
            "すべての会話とメッセージ",
            "アップロードしたファイルとフォルダ",
            "保存したプロンプトと設定",
            "利用履歴と分析データ",
        ],
        listIntro: "次のデータを削除しました：",
        quiet: "ご不明な点は、データ保護責任者（{email}）までお問い合わせください。",
        title: "アカウントを削除しました",
    },
    pl: {
        erased: "Twoje konto i wszystkie powiązane dane osobowe zostały trwale usunięte z naszych systemów zgodnie z Twoim wnioskiem i art. 17 RODO (prawo do usunięcia danych).",
        final: "Tego nie można cofnąć. Aby znów korzystać z Neore, załóż nowe konto.",
        list: [
            "Twój profil i informacje o koncie",
            "Wszystkie rozmowy i wiadomości",
            "Przesłane pliki i foldery",
            "Zapisane prompty i preferencje",
            "Historię użycia i dane analityczne",
        ],
        listIntro: "Usunięto następujące dane:",
        quiet: "W razie pytań skontaktuj się z naszym inspektorem ochrony danych pod adresem {email}.",
        title: "Twoje konto zostało usunięte",
    },
    pt: {
        erased: "Sua conta e todos os dados pessoais associados foram excluídos permanentemente dos nossos sistemas, conforme o seu pedido e o artigo 17 do GDPR (direito ao apagamento).",
        final: "Isso não pode ser desfeito. Para usar o Neore de novo, crie uma nova conta.",
        list: [
            "Seu perfil e as informações da conta",
            "Todas as conversas e mensagens",
            "Arquivos e pastas enviados",
            "Prompts e preferências salvos",
            "Histórico de uso e dados de análise",
        ],
        listIntro: "Os seguintes dados foram removidos:",
        quiet: "Se tiver dúvidas, entre em contato com o nosso encarregado de proteção de dados em {email}.",
        title: "Sua conta foi excluída",
    },
    zh: {
        erased: "根据你的请求以及 GDPR 第 17 条（删除权），你的账号及所有相关个人数据已从我们的系统中永久删除。",
        final: "此操作无法撤销。如需再次使用 Neore，请创建新账号。",
        list: ["你的个人资料和账号信息", "所有对话和消息", "上传的文件和文件夹", "保存的提示词和偏好设置", "使用记录和分析数据"],
        listIntro: "以下数据已被删除：",
        quiet: "如有疑问，请通过 {email} 联系我们的数据保护官。",
        title: "你的账号已删除",
    },
};

export const subject = (locale: EmailLocale): string => copy[locale].title;

const AccountDeletionConfirmedEmail = ({ locale }: { locale: EmailLocale }): ReactElement => {
    const words = copy[locale];

    return (
        <BaseEmail locale={locale} previewText={words.title} title={words.title}>
            <EmailText>{words.erased}</EmailText>
            <EmailText>{words.listIntro}</EmailText>
            <ul className={classes.ink} style={styles.list}>
                {words.list.map((item) => (
                    <li key={item}>{item}</li>
                ))}
            </ul>
            <EmailText>{words.final}</EmailText>
            <EmailQuiet>{fill(words.quiet, { email: process.env.DPO_EMAIL || "dpo@example.com" })}</EmailQuiet>
        </BaseEmail>
    );
};

export default AccountDeletionConfirmedEmail;
