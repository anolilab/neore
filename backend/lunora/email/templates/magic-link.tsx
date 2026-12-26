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
        action: "Anmelden",
        ignore: "Wenn du dich nicht anmelden wolltest, kannst du diese E-Mail ignorieren.",
        preview: "Dein Link zur Anmeldung bei Neore",
        subject: "Bei deinem Konto anmelden",
        text: "Mit diesem Link meldest du dich an. Er funktioniert nur einmal.",
        title: "Anmelden",
    },
    en: {
        action: "Sign in",
        ignore: "If you didn't try to sign in, you can ignore this email.",
        preview: "Your link to sign in to Neore",
        subject: "Sign in to your account",
        text: "This link signs you in. It works once.",
        title: "Sign in",
    },
    es: {
        action: "Iniciar sesión",
        ignore: "Si no intentaste iniciar sesión, puedes ignorar este correo.",
        preview: "Tu enlace para iniciar sesión en Neore",
        subject: "Inicia sesión en tu cuenta",
        text: "Este enlace inicia tu sesión. Solo funciona una vez.",
        title: "Iniciar sesión",
    },
    fr: {
        action: "Se connecter",
        ignore: "Si vous n’avez pas essayé de vous connecter, vous pouvez ignorer cet e-mail.",
        preview: "Votre lien pour vous connecter à Neore",
        subject: "Connectez-vous à votre compte",
        text: "Ce lien vous connecte. Il ne fonctionne qu’une seule fois.",
        title: "Se connecter",
    },
    it: {
        action: "Accedi",
        ignore: "Se non hai provato ad accedere, puoi ignorare questa email.",
        preview: "Il tuo link per accedere a Neore",
        subject: "Accedi al tuo account",
        text: "Questo link ti fa accedere. Funziona una sola volta.",
        title: "Accedi",
    },
    ja: {
        action: "サインイン",
        ignore: "サインインしようとした覚えがない場合は、このメールを無視してください。",
        preview: "Neore にサインインするためのリンク",
        subject: "アカウントにサインイン",
        text: "このリンクからサインインできます。1 回のみ使えます。",
        title: "サインイン",
    },
    pl: {
        action: "Zaloguj się",
        ignore: "Jeśli to nie Ty próbujesz się zalogować, możesz zignorować tę wiadomość.",
        preview: "Twój link do logowania w Neore",
        subject: "Zaloguj się na swoje konto",
        text: "Ten link Cię zaloguje. Działa tylko raz.",
        title: "Zaloguj się",
    },
    pt: {
        action: "Entrar",
        ignore: "Se você não tentou entrar, pode ignorar este e-mail.",
        preview: "Seu link para entrar no Neore",
        subject: "Entre na sua conta",
        text: "Este link faz seu login. Ele funciona uma única vez.",
        title: "Entrar",
    },
    zh: {
        action: "登录",
        ignore: "如果你没有尝试登录，可以忽略这封邮件。",
        preview: "登录 Neore 的链接",
        subject: "登录你的账号",
        text: "这个链接可以让你登录，只能使用一次。",
        title: "登录",
    },
};

export const subject = (locale: EmailLocale): string => copy[locale].subject;

const MagicLinkEmail = ({ locale, url }: { locale: EmailLocale; url: string }) => {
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

export default MagicLinkEmail;
