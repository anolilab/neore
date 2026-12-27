import type { EmailLocale } from "../locale";
import { BaseEmail, EmailQuiet, EmailText } from "./components/base-email";
import type { Dictionary } from "./components/copy";

interface Words {
    /** What to do if the person did not make the change. */
    notYou: string;
    off: { text: string; title: string };
    on: { text: string; title: string };
}

export const copy: Dictionary<Words> = {
    de: {
        notYou: "Wenn du das nicht warst, kann sich jemand anderes bei deinem Konto anmelden. Setze dein Passwort zurück, melde in deinen Sicherheitseinstellungen alle Sitzungen ab und wende dich an den Support.",
        off: {
            text: "Die Authentifikator-App wurde von deinem Konto entfernt. Neore fragt beim Anmelden nicht mehr nach ihrem Code.",
            title: "Die Zwei-Faktor-Anmeldung wurde ausgeschaltet",
        },
        on: {
            text: "Deinem Konto wurde eine Authentifikator-App hinzugefügt. Neore kann beim Anmelden nach ihrem Code fragen.",
            title: "Die Zwei-Faktor-Anmeldung wurde eingeschaltet",
        },
    },
    en: {
        notYou: "If this was not you, someone else can sign in to your account. Reset your password, sign out every session in your security settings and contact support.",
        off: {
            text: "The authenticator app was removed from your account. Neore no longer asks for its code.",
            title: "Two-factor sign-in was turned off",
        },
        on: {
            text: "An authenticator app was added to your account. Neore can ask for its code when you sign in.",
            title: "Two-factor sign-in was turned on",
        },
    },
    es: {
        notYou: "Si no fuiste tú, otra persona puede iniciar sesión en tu cuenta. Restablece tu contraseña, cierra todas las sesiones en la configuración de seguridad y contacta con soporte.",
        off: {
            text: "Se quitó la app de autenticación de tu cuenta. Neore ya no pide su código.",
            title: "Se desactivó la autenticación en dos pasos",
        },
        on: {
            text: "Se añadió una app de autenticación a tu cuenta. Neore puede pedir su código cuando inicies sesión.",
            title: "Se activó la autenticación en dos pasos",
        },
    },
    fr: {
        notYou: "Si ce n’était pas vous, quelqu’un d’autre peut se connecter à votre compte. Réinitialisez votre mot de passe, déconnectez toutes les sessions dans vos paramètres de sécurité et contactez le support.",
        off: {
            text: "L’application d’authentification a été retirée de votre compte. Neore ne demande plus son code.",
            title: "L’authentification à deux facteurs a été désactivée",
        },
        on: {
            text: "Une application d’authentification a été ajoutée à votre compte. Neore peut demander son code lorsque vous vous connectez.",
            title: "L’authentification à deux facteurs a été activée",
        },
    },
    it: {
        notYou: "Se non sei stato tu a fare questa modifica, qualcun altro può accedere al tuo account. Reimposta la tua password, esci da tutte le sessioni nelle impostazioni di sicurezza e contatta l’assistenza.",
        off: {
            text: "L’app di autenticazione è stata rimossa dal tuo account. Neore non chiede più il suo codice.",
            title: "L’autenticazione a due fattori è stata disattivata",
        },
        on: {
            text: "È stata aggiunta un’app di autenticazione al tuo account. Neore può chiedere il suo codice quando accedi.",
            title: "L’autenticazione a due fattori è stata attivata",
        },
    },
    ja: {
        notYou: "心当たりがない場合、他の人があなたのアカウントにサインインできる状態です。パスワードをリセットし、セキュリティ設定ですべてのセッションからサインアウトして、サポートにご連絡ください。",
        off: {
            text: "アカウントから認証アプリが削除されました。Neore はサインイン時にそのコードを求めなくなります。",
            title: "二要素認証をオフにしました",
        },
        on: {
            text: "アカウントに認証アプリが追加されました。サインイン時に、Neore がそのコードを求めることがあります。",
            title: "二要素認証をオンにしました",
        },
    },
    pl: {
        notYou: "Jeśli to nie Ty, ktoś inny może zalogować się na Twoje konto. Zresetuj hasło, wyloguj wszystkie sesje w ustawieniach bezpieczeństwa i skontaktuj się z pomocą techniczną.",
        off: {
            text: "Z Twojego konta usunięto aplikację uwierzytelniającą. Neore nie prosi już o jej kod.",
            title: "Wyłączono uwierzytelnianie dwuskładnikowe",
        },
        on: {
            text: "Do Twojego konta dodano aplikację uwierzytelniającą. Neore może prosić o jej kod przy logowaniu.",
            title: "Włączono uwierzytelnianie dwuskładnikowe",
        },
    },
    pt: {
        notYou: "Se não foi você, outra pessoa pode entrar na sua conta. Redefina sua senha, encerre todas as sessões nas configurações de segurança e entre em contato com o suporte.",
        off: {
            text: "O app autenticador foi removido da sua conta. O Neore não pede mais o código dele.",
            title: "A autenticação de dois fatores foi desativada",
        },
        on: {
            text: "Um app autenticador foi adicionado à sua conta. O Neore pode pedir o código dele quando você entrar.",
            title: "A autenticação de dois fatores foi ativada",
        },
    },
    zh: {
        notYou: "如果这不是你的操作，别人可能可以登录你的账号。请重置密码，在安全设置中退出所有会话，并联系支持团队。",
        off: {
            text: "你的账号已移除身份验证器应用。Neore 不会再要求输入它的验证码。",
            title: "双重验证已关闭",
        },
        on: {
            text: "你的账号已添加身份验证器应用。登录时，Neore 可能会要求输入它的验证码。",
            title: "双重验证已开启",
        },
    },
};

export const subject = (locale: EmailLocale, enabled: boolean): string => copy[locale][enabled ? "on" : "off"].title;

const TwoFactorChangedEmail = ({ enabled, locale }: { enabled: boolean; locale: EmailLocale }) => {
    const { text, title } = copy[locale][enabled ? "on" : "off"];

    return (
        <BaseEmail locale={locale} previewText={title} title={title}>
            <EmailText>{text}</EmailText>
            <EmailQuiet>{copy[locale].notYou}</EmailQuiet>
        </BaseEmail>
    );
};

export default TwoFactorChangedEmail;
