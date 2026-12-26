import type { EmailLocale } from "../locale";
import { BaseEmail, EmailAction, EmailQuiet, EmailText } from "./components/base-email";
import type { Dictionary } from "./components/copy";

interface Words {
    action: string;
    ignore: string;
    preview: string;
    subject: string;
    text: string;
    title: string;
}

export const copy: Dictionary<Words> = {
    de: {
        action: "Neues Passwort wählen",
        ignore: "Wenn du das nicht angefordert hast, kannst du diese E-Mail ignorieren. Dein Passwort bleibt, wie es ist.",
        preview: "Passwort zurücksetzen",
        subject: "Passwort zurücksetzen",
        text: "Wähle ein neues Passwort für dein Konto.",
        title: "Passwort zurücksetzen",
    },
    en: {
        action: "Choose a new password",
        ignore: "If you didn't ask for this, you can ignore this email. Your password stays as it is.",
        preview: "Reset your password",
        subject: "Reset your password",
        text: "Choose a new password for your account.",
        title: "Reset your password",
    },
    es: {
        action: "Elegir una contraseña nueva",
        ignore: "Si no lo pediste, puedes ignorar este correo. Tu contraseña no cambia.",
        preview: "Restablece tu contraseña",
        subject: "Restablece tu contraseña",
        text: "Elige una contraseña nueva para tu cuenta.",
        title: "Restablece tu contraseña",
    },
    fr: {
        action: "Choisir un nouveau mot de passe",
        ignore: "Si vous n’êtes pas à l’origine de cette demande, vous pouvez ignorer cet e-mail. Votre mot de passe reste inchangé.",
        preview: "Réinitialisez votre mot de passe",
        subject: "Réinitialisez votre mot de passe",
        text: "Choisissez un nouveau mot de passe pour votre compte.",
        title: "Réinitialisez votre mot de passe",
    },
    it: {
        action: "Scegli una nuova password",
        ignore: "Se non l’hai richiesto, puoi ignorare questa email. La tua password resta quella di prima.",
        preview: "Reimposta la tua password",
        subject: "Reimposta la tua password",
        text: "Scegli una nuova password per il tuo account.",
        title: "Reimposta la tua password",
    },
    ja: {
        action: "新しいパスワードを設定",
        ignore: "このメールに心当たりがない場合は、無視してください。パスワードは変更されません。",
        preview: "パスワードをリセット",
        subject: "パスワードをリセット",
        text: "アカウントの新しいパスワードを設定してください。",
        title: "パスワードをリセット",
    },
    pl: {
        action: "Wybierz nowe hasło",
        ignore: "Jeśli to nie Ty o to prosisz, zignoruj tę wiadomość. Twoje hasło pozostanie bez zmian.",
        preview: "Zresetuj hasło",
        subject: "Zresetuj hasło",
        text: "Wybierz nowe hasło do swojego konta.",
        title: "Zresetuj hasło",
    },
    pt: {
        action: "Escolher uma nova senha",
        ignore: "Se você não pediu isso, pode ignorar este e-mail. Sua senha continua a mesma.",
        preview: "Redefina sua senha",
        subject: "Redefina sua senha",
        text: "Escolha uma nova senha para sua conta.",
        title: "Redefina sua senha",
    },
    zh: {
        action: "设置新密码",
        ignore: "如果这不是你的操作，可以忽略这封邮件，你的密码不会改变。",
        preview: "重置你的密码",
        subject: "重置你的密码",
        text: "为你的账号设置一个新密码。",
        title: "重置密码",
    },
};

export const subject = (locale: EmailLocale): string => copy[locale].subject;

const ResetPasswordEmail = ({ locale, url }: { locale: EmailLocale; url: string }) => {
    const words = copy[locale];

    return (
        <BaseEmail locale={locale} previewText={words.preview} title={words.title}>
            <EmailText>{words.text}</EmailText>
            <EmailAction href={url} locale={locale}>
                {words.action}
            </EmailAction>
            <EmailQuiet>{words.ignore}</EmailQuiet>
        </BaseEmail>
    );
};

export default ResetPasswordEmail;
