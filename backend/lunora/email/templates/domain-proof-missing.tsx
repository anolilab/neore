import type { EmailLocale } from "../locale";
import { BaseEmail, EmailQuiet, EmailText } from "./components/base-email";
import type { Dictionary } from "./components/copy";
import { fill, fillText, formatDate } from "./components/copy";

/** `{domain}` is the domain, `{date}` the day the proof lapses. The grace period is a week (`PROOF_GRACE_MS`), written out in each language. */
interface Words {
    /** Where the record to add is. */
    howTo: string;
    lapsed: { text: string; title: string };
    missing: { text: string; title: string };
}

export const copy: Dictionary<Words> = {
    de: {
        howTo: "Den Eintrag, den du hinzufügen musst, findest du unter Einstellungen, Organisation, Unternehmensdomains. Wenn die Domain nicht mehr dir gehört, entferne sie dort.",
        lapsed: {
            text: "Der DNS-Eintrag, der beweist, dass {domain} deiner Organisation gehört, fehlt seit einer Woche. Personen mit einer Adresse bei {domain} können das Single Sign-On deiner Organisation nicht mehr nutzen und ihr nicht ohne Einladung beitreten.",
            title: "{domain} ist nicht mehr verifiziert",
        },
        missing: {
            text: "Neore findet den DNS-Eintrag nicht mehr, der beweist, dass {domain} deiner Organisation gehört. Ist er bis zum {date} nicht wieder da, können Personen mit einer Adresse bei {domain} das Single Sign-On deiner Organisation nicht mehr nutzen und ihr nicht ohne Einladung beitreten.",
            title: "Der DNS-Eintrag von {domain} fehlt",
        },
    },
    en: {
        howTo: "The record to add is in Settings, under Organization, in Company domains. If the domain is no longer yours, remove it there.",
        lapsed: {
            text: "The DNS record that proves {domain} is your organization's has been missing for a week. People with an address of {domain} can no longer use your organization's single sign-on or join it without an invitation.",
            title: "{domain} is no longer verified",
        },
        missing: {
            text: "Neore can no longer find the DNS record that proves {domain} is your organization's. If it is not back by {date}, people with an address of {domain} can no longer use your organization's single sign-on or join it without an invitation.",
            title: "The DNS record of {domain} is missing",
        },
    },
    es: {
        howTo: "El registro que debes añadir está en Configuración, en Organización, en Dominios de la empresa. Si el dominio ya no es tuyo, quítalo ahí.",
        lapsed: {
            text: "El registro DNS que demuestra que {domain} pertenece a tu organización lleva una semana sin estar. Las personas con una dirección de {domain} ya no pueden usar el inicio de sesión único de tu organización ni unirse sin una invitación.",
            title: "{domain} ya no está verificado",
        },
        missing: {
            text: "Neore ya no encuentra el registro DNS que demuestra que {domain} pertenece a tu organización. Si no vuelve a estar antes del {date}, las personas con una dirección de {domain} ya no podrán usar el inicio de sesión único de tu organización ni unirse sin una invitación.",
            title: "Falta el registro DNS de {domain}",
        },
    },
    fr: {
        howTo: "L’enregistrement à ajouter se trouve dans Paramètres, sous Organisation, dans Domaines de l’entreprise. Si le domaine n’est plus à vous, supprimez-le à cet endroit.",
        lapsed: {
            text: "L’enregistrement DNS qui prouve que {domain} appartient à votre organisation est absent depuis une semaine. Les personnes ayant une adresse e-mail sur {domain} ne peuvent plus utiliser l’authentification unique de votre organisation ni la rejoindre sans invitation.",
            title: "{domain} n’est plus vérifié",
        },
        missing: {
            text: "Neore ne trouve plus l’enregistrement DNS qui prouve que {domain} appartient à votre organisation. S’il n’est pas revenu d’ici le {date}, les personnes ayant une adresse e-mail sur {domain} ne pourront plus utiliser l’authentification unique de votre organisation ni la rejoindre sans invitation.",
            title: "L’enregistrement DNS de {domain} est introuvable",
        },
    },
    it: {
        howTo: "Il record da aggiungere si trova in Impostazioni, sotto Organizzazione, in Domini aziendali. Se il dominio non è più tuo, rimuovilo da lì.",
        lapsed: {
            text: "Il record DNS che dimostra che {domain} appartiene alla tua organizzazione manca da una settimana. Le persone con un indirizzo di {domain} non possono più usare il single sign-on della tua organizzazione né unirsi senza un invito.",
            title: "{domain} non è più verificato",
        },
        missing: {
            text: "Neore non trova più il record DNS che dimostra che {domain} appartiene alla tua organizzazione. Se non torna entro la data del {date}, le persone con un indirizzo di {domain} non potranno più usare il single sign-on della tua organizzazione né unirsi senza un invito.",
            title: "Manca il record DNS di {domain}",
        },
    },
    ja: {
        howTo: "追加するレコードは、設定の「組織」にある「会社のドメイン」に表示されています。ドメインがすでに自社のものでない場合は、そこから削除してください。",
        lapsed: {
            text: "{domain} が組織のものであることを証明する DNS レコードが、1 週間見つかっていません。{domain} のアドレスを持つ人は、組織のシングルサインオンを使えなくなりました。招待なしで参加することもできません。",
            title: "{domain} は未確認になりました",
        },
        missing: {
            text: "{domain} が組織のものであることを証明する DNS レコードが、Neore から見つからなくなりました。{date}までに元に戻らない場合、{domain} のアドレスを持つ人は、組織のシングルサインオンを使えなくなり、招待なしでは参加できなくなります。",
            title: "{domain} の DNS レコードが見つかりません",
        },
    },
    pl: {
        howTo: "Rekord do dodania znajdziesz w Ustawieniach, w sekcji Organizacja, w Domenach firmowych. Jeśli domena nie należy już do Ciebie, usuń ją tam.",
        lapsed: {
            text: "Rekord DNS potwierdzający, że {domain} należy do Twojej organizacji, nie istnieje od tygodnia. Osoby z adresem w domenie {domain} nie mogą już korzystać z logowania jednokrotnego Twojej organizacji ani dołączać do niej bez zaproszenia.",
            title: "Domena {domain} nie jest już zweryfikowana",
        },
        missing: {
            text: "Neore nie może już znaleźć rekordu DNS potwierdzającego, że {domain} należy do Twojej organizacji. Jeśli nie wróci do {date}, osoby z adresem w domenie {domain} nie będą mogły korzystać z logowania jednokrotnego Twojej organizacji ani dołączać do niej bez zaproszenia.",
            title: "Brakuje rekordu DNS domeny {domain}",
        },
    },
    pt: {
        howTo: "O registro a adicionar está em Configurações, em Organização, em Domínios da empresa. Se o domínio não é mais seu, remova-o de lá.",
        lapsed: {
            text: "O registro DNS que comprova que {domain} pertence à sua organização está ausente há uma semana. As pessoas com um endereço de {domain} não podem mais usar o login único da sua organização nem participar dela sem um convite.",
            title: "{domain} não está mais verificado",
        },
        missing: {
            text: "O Neore não encontra mais o registro DNS que comprova que {domain} pertence à sua organização. Se ele não voltar até {date}, as pessoas com um endereço de {domain} não poderão mais usar o login único da sua organização nem participar dela sem um convite.",
            title: "O registro DNS de {domain} está ausente",
        },
    },
    zh: {
        howTo: "需要添加的记录在“设置”的“组织”下的“公司域名”中。如果这个域名已不属于你，请在那里将它移除。",
        lapsed: {
            text: "用来证明 {domain} 属于你的组织的 DNS 记录已经缺失一周。使用 {domain} 地址的人已无法再使用你组织的单点登录，也无法在没有邀请的情况下加入。",
            title: "{domain} 不再处于已验证状态",
        },
        missing: {
            text: "Neore 已找不到用来证明 {domain} 属于你的组织的 DNS 记录。如果在 {date} 前没有恢复，使用 {domain} 地址的人将无法再使用你组织的单点登录，也无法在没有邀请的情况下加入。",
            title: "找不到 {domain} 的 DNS 记录",
        },
    },
};

export const subject = (locale: EmailLocale, { domain, isLapsed }: { domain: string; isLapsed: boolean }): string =>
    fillText(copy[locale][isLapsed ? "lapsed" : "missing"].title, { domain });

interface DomainProofMissingProps {
    domain: string;
    isLapsed: boolean;
    /** When the proof lapses, in milliseconds. */
    lapsesAt: number;
    locale: EmailLocale;
}

const DomainProofMissingEmail = ({ domain, isLapsed, lapsesAt, locale }: DomainProofMissingProps) => {
    const words = copy[locale][isLapsed ? "lapsed" : "missing"];
    const title = fillText(words.title, { domain });

    return (
        <BaseEmail locale={locale} previewText={title} title={title}>
            <EmailText>{fill(words.text, { date: formatDate(locale, lapsesAt), domain })}</EmailText>
            <EmailQuiet>{copy[locale].howTo}</EmailQuiet>
        </BaseEmail>
    );
};

export default DomainProofMissingEmail;
