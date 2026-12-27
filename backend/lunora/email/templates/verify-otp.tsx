import type { EmailLocale } from "../locale";
import { BaseEmail, EmailQuiet, EmailText } from "./components/base-email";
import type { Dictionary } from "./components/copy";
import { classes, styles } from "./components/styles";

interface Words {
    ignore: string;
    preview: string;
    subject: string;
    /** Ends where the code begins. */
    text: string;
    title: string;
}

export const copy: Dictionary<Words> = {
    de: {
        ignore: "Wenn du kein Konto erstellt hast, kannst du diese E-Mail ignorieren.",
        preview: "Dein Verifizierungscode",
        subject: "Verifiziere deine E-Mail-Adresse",
        text: "Gib diesen Code ein, um deine E-Mail-Adresse zu verifizieren:",
        title: "Verifiziere deine E-Mail",
    },
    en: {
        ignore: "If you didn't create an account, you can ignore this email.",
        preview: "Your verification code",
        subject: "Verify your email address",
        text: "Enter this code to verify your email address:",
        title: "Verify your email",
    },
    es: {
        ignore: "Si no creaste una cuenta, puedes ignorar este correo.",
        preview: "Tu código de verificación",
        subject: "Verifica tu dirección de correo electrónico",
        text: "Introduce este código para verificar tu dirección de correo electrónico:",
        title: "Verifica tu correo",
    },
    fr: {
        ignore: "Si vous n’avez pas créé de compte, vous pouvez ignorer cet e-mail.",
        preview: "Votre code de vérification",
        subject: "Vérifiez votre adresse e-mail",
        text: "Saisissez ce code pour vérifier votre adresse e-mail\u{A0}:",
        title: "Vérifiez votre adresse e-mail",
    },
    it: {
        ignore: "Se non hai creato un account, puoi ignorare questa email.",
        preview: "Il tuo codice di verifica",
        subject: "Verifica il tuo indirizzo email",
        text: "Inserisci questo codice per verificare il tuo indirizzo email:",
        title: "Verifica la tua email",
    },
    ja: {
        ignore: "アカウントを作成した覚えがない場合は、このメールを無視してください。",
        preview: "確認コード",
        subject: "メールアドレスを認証してください",
        text: "メールアドレスを認証するには、次のコードを入力してください：",
        title: "メールアドレスを認証",
    },
    pl: {
        ignore: "Jeśli to nie Ty zakładasz konto, możesz zignorować tę wiadomość.",
        preview: "Twój kod weryfikacyjny",
        subject: "Zweryfikuj swój adres e-mail",
        text: "Wpisz ten kod, aby zweryfikować swój adres e-mail:",
        title: "Zweryfikuj swój e-mail",
    },
    pt: {
        ignore: "Se você não criou uma conta, pode ignorar este e-mail.",
        preview: "Seu código de verificação",
        subject: "Verifique seu endereço de e-mail",
        text: "Digite este código para verificar seu endereço de e-mail:",
        title: "Verifique seu e-mail",
    },
    zh: {
        ignore: "如果你没有创建账号，可以忽略这封邮件。",
        preview: "你的验证码",
        subject: "验证你的邮箱地址",
        text: "输入下面的验证码来验证你的邮箱地址：",
        title: "验证你的邮箱",
    },
};

export const subject = (locale: EmailLocale): string => copy[locale].subject;

const VerifyOTP = ({ code, locale }: { code: string; locale: EmailLocale }) => {
    const words = copy[locale];

    return (
        <BaseEmail locale={locale} previewText={words.preview} title={words.title}>
            <EmailText>{words.text}</EmailText>
            <code className={classes.code} style={styles.code}>
                {code}
            </code>
            <EmailQuiet>{words.ignore}</EmailQuiet>
        </BaseEmail>
    );
};

export default VerifyOTP;
