import type { EmailLocale } from "../locale";
import { BaseEmail, EmailAction, EmailQuiet, EmailText } from "./components/base-email";
import type { Dictionary } from "./components/copy";

interface Words {
    action: string;
    ignore: string;
    /** The line an inbox shows after the subject. */
    preview: string;
    subject: string;
    text: string;
    title: string;
}

export const copy: Dictionary<Words> = {
    de: {
        action: "E-Mail-Adresse verifizieren",
        ignore: "Wenn du kein Konto erstellt hast, kannst du diese E-Mail ignorieren.",
        preview: "Verifiziere deine E-Mail-Adresse",
        subject: "Verifiziere deine E-Mail-Adresse",
        text: "Bestätige, dass diese Adresse dir gehört.",
        title: "Verifiziere deine E-Mail",
    },
    en: {
        action: "Verify email address",
        ignore: "If you didn't create an account, you can ignore this email.",
        preview: "Verify your email address",
        subject: "Verify your email address",
        text: "Confirm that this address is yours.",
        title: "Verify your email",
    },
    es: {
        action: "Verificar dirección de correo",
        ignore: "Si no creaste una cuenta, puedes ignorar este correo.",
        preview: "Verifica tu dirección de correo electrónico",
        subject: "Verifica tu dirección de correo electrónico",
        text: "Confirma que esta dirección es tuya.",
        title: "Verifica tu correo",
    },
    fr: {
        action: "Vérifier l’adresse e-mail",
        ignore: "Si vous n’avez pas créé de compte, vous pouvez ignorer cet e-mail.",
        preview: "Vérifiez votre adresse e-mail",
        subject: "Vérifiez votre adresse e-mail",
        text: "Confirmez que cette adresse est bien la vôtre.",
        title: "Vérifiez votre adresse e-mail",
    },
    it: {
        action: "Verifica l’indirizzo email",
        ignore: "Se non hai creato un account, puoi ignorare questa email.",
        preview: "Verifica il tuo indirizzo email",
        subject: "Verifica il tuo indirizzo email",
        text: "Conferma che questo indirizzo è tuo.",
        title: "Verifica la tua email",
    },
    ja: {
        action: "メールアドレスを認証",
        ignore: "アカウントを作成した覚えがない場合は、このメールを無視してください。",
        preview: "メールアドレスを認証してください",
        subject: "メールアドレスを認証してください",
        text: "このメールアドレスがご自身のものであることを確認してください。",
        title: "メールアドレスを認証",
    },
    pl: {
        action: "Zweryfikuj adres e-mail",
        ignore: "Jeśli to nie Ty zakładasz konto, możesz zignorować tę wiadomość.",
        preview: "Zweryfikuj swój adres e-mail",
        subject: "Zweryfikuj swój adres e-mail",
        text: "Potwierdź, że ten adres należy do Ciebie.",
        title: "Zweryfikuj swój e-mail",
    },
    pt: {
        action: "Verificar endereço de e-mail",
        ignore: "Se você não criou uma conta, pode ignorar este e-mail.",
        preview: "Verifique seu endereço de e-mail",
        subject: "Verifique seu endereço de e-mail",
        text: "Confirme que este endereço é seu.",
        title: "Verifique seu e-mail",
    },
    zh: {
        action: "验证邮箱地址",
        ignore: "如果你没有创建账号，可以忽略这封邮件。",
        preview: "验证你的邮箱地址",
        subject: "验证你的邮箱地址",
        text: "请确认这个邮箱地址是你的。",
        title: "验证你的邮箱",
    },
};

export const subject = (locale: EmailLocale): string => copy[locale].subject;

const VerifyEmail = ({ locale, url }: { locale: EmailLocale; url: string }) => {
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

export default VerifyEmail;
