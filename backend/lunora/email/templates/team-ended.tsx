import type { EmailLocale } from "../locale";
import { BaseEmail, EmailAction, EmailQuiet, EmailText } from "./components/base-email";
import type { Dictionary } from "./components/copy";
import { fill, fillText } from "./components/copy";

/** `{organization}` is the name people gave it, `{members}` the number of its members. */
interface Words {
    action: string;
    /** For an organization with one member, who is the reader. */
    keepsAlone: string;
    keepsMany: string;
    paused: string;
    preview: string;
    title: string;
    why: string;
}

export const copy: Dictionary<Words> = {
    de: {
        action: "Team wieder holen",
        keepsAlone: "Du verlierst keinen Zugriff. Deine Chats und deine Sicherheitsregeln bleiben, wie sie sind.",
        keepsMany: "Niemand verliert den Zugriff. Deine {members} Mitglieder, ihre geteilten Chats und deine Sicherheitsregeln bleiben, wie sie sind.",
        paused: "Bis du Team wieder hast, kannst du keine Personen einladen, keine Sicherheitseinstellungen hinzufügen oder verschärfen und weder das Audit-Protokoll noch die Auswertungen öffnen. Was eingerichtet ist, kannst du weiter reparieren, lockern oder entfernen.",
        preview: "Niemand verliert den Zugriff",
        title: "Team ist für {organization} beendet",
        why: "Du bekommst diese E-Mail, weil du Inhaber von {organization} bist.",
    },
    en: {
        action: "Get Team again",
        keepsAlone: "You lose no access. Your chats and your security rules stay as they are.",
        keepsMany: "Nobody loses access. Your {members} members, their shared chats and your security rules stay as they are.",
        paused: "Until you have Team again you cannot invite people, add or tighten security settings, or open the audit log and the usage analytics. You can still repair, loosen or remove what is set up.",
        preview: "Nobody loses access",
        title: "Team has ended for {organization}",
        why: "You get this email because you are an owner of {organization}.",
    },
    es: {
        action: "Obtener Team de nuevo",
        keepsAlone: "No pierdes el acceso. Tus chats y tus reglas de seguridad siguen como están.",
        keepsMany: "Nadie pierde el acceso. Tus {members} miembros, sus chats compartidos y tus reglas de seguridad siguen como están.",
        paused: "Hasta que vuelvas a tener Team, no puedes invitar a personas, añadir ni endurecer ajustes de seguridad ni abrir el registro de auditoría o las analíticas. Lo que ya está configurado puedes repararlo, relajarlo o quitarlo.",
        preview: "Nadie pierde el acceso",
        title: "Team ha terminado para {organization}",
        why: "Recibes este correo porque eres propietario de {organization}.",
    },
    fr: {
        action: "Reprendre Team",
        keepsAlone: "Vous ne perdez pas votre accès. Vos chats et vos règles de sécurité restent tels quels.",
        keepsMany: "Personne ne perd son accès. Vos {members} membres, leurs chats partagés et vos règles de sécurité restent tels quels.",
        paused: "Tant que vous n’avez pas repris Team, vous ne pouvez pas inviter de personnes, ajouter ou durcir des paramètres de sécurité, ni ouvrir le journal d’audit et les statistiques. Vous pouvez toujours réparer, assouplir ou supprimer ce qui est configuré.",
        preview: "Personne ne perd son accès",
        title: "Team a pris fin pour {organization}",
        why: "Vous recevez cet e-mail parce que vous êtes propriétaire de {organization}.",
    },
    it: {
        action: "Ottieni di nuovo Team",
        keepsAlone: "Non perdi l’accesso. Le tue chat e le tue regole di sicurezza restano come sono.",
        keepsMany: "Nessuno perde l’accesso. I tuoi {members} membri, le loro chat condivise e le tue regole di sicurezza restano come sono.",
        paused: "Finché non hai di nuovo Team, non puoi invitare persone, aggiungere o inasprire impostazioni di sicurezza né aprire il registro di controllo e le analisi. Puoi comunque riparare, allentare o rimuovere ciò che è configurato.",
        preview: "Nessuno perde l’accesso",
        title: "Team è terminato per {organization}",
        why: "Ricevi questa email perché sei proprietario di {organization}.",
    },
    ja: {
        action: "Team をもう一度始める",
        keepsAlone: "アクセスはそのままです。チャットもセキュリティルールも変わりません。",
        keepsMany: "全員のアクセスはそのままです。{members} 人のメンバー、共有チャット、セキュリティルールも変わりません。",
        paused: "再び Team にするまで、メンバーの招待、セキュリティ設定の追加や強化、監査ログと分析の表示はできません。設定済みのものは、引き続き修復、緩和、削除ができます。",
        preview: "全員のアクセスはそのままです",
        title: "{organization} の Team が終了しました",
        why: "このメールは、{organization} のオーナーにお送りしています。",
    },
    pl: {
        action: "Wykup Team ponownie",
        keepsAlone: "Nie tracisz dostępu. Twoje czaty i zasady bezpieczeństwa pozostają bez zmian.",
        keepsMany: "Nikt nie traci dostępu. Członkowie ({members}), ich udostępnione czaty i Twoje zasady bezpieczeństwa pozostają bez zmian.",
        paused: "Dopóki nie masz znowu Team, nie możesz zapraszać osób, dodawać ani zaostrzać ustawień bezpieczeństwa ani otwierać dziennika audytu i analityki. To, co jest skonfigurowane, nadal możesz naprawić, złagodzić lub usunąć.",
        preview: "Nikt nie traci dostępu",
        title: "Plan Team dla {organization} się zakończył",
        why: "Otrzymujesz tę wiadomość, ponieważ jesteś właścicielem {organization}.",
    },
    pt: {
        action: "Contratar o Team de novo",
        keepsAlone: "Você não perde o acesso. Seus chats e suas regras de segurança continuam como estão.",
        keepsMany: "Ninguém perde o acesso. Seus {members} membros, os chats compartilhados deles e suas regras de segurança continuam como estão.",
        paused: "Até ter o Team de novo, você não pode convidar pessoas, adicionar ou endurecer configurações de segurança nem abrir o log de auditoria e as análises. Você ainda pode reparar, afrouxar ou remover o que está configurado.",
        preview: "Ninguém perde o acesso",
        title: "O Team terminou para {organization}",
        why: "Você recebe este e-mail porque é proprietário de {organization}.",
    },
    zh: {
        action: "重新开通 Team",
        keepsAlone: "你不会失去访问权限。你的聊天和安全规则保持不变。",
        keepsMany: "没有人会失去访问权限。你的 {members} 位成员、他们共享的聊天和你的安全规则都保持不变。",
        paused: "在重新拥有 Team 之前，你无法邀请成员、添加或收紧安全设置，也无法打开审计日志和使用分析。已设置的内容仍可修复、放宽或移除。",
        preview: "没有人会失去访问权限",
        title: "{organization} 的 Team 已结束",
        why: "你收到这封邮件，是因为你是 {organization} 的所有者。",
    },
};

/** On one line, whatever was typed as the organization's name. */
export const subject = (locale: EmailLocale, organizationName: string): string =>
    fillText(copy[locale].title, { organization: organizationName }).replaceAll(/\s+/gu, " ");

interface TeamEndedEmailProps {
    locale: EmailLocale;
    members: number;
    organizationName: string;
    /** Where the owner starts Team again: the members tab of the organization's settings. */
    teamUrl: string;
}

const TeamEndedEmail = ({ locale, members, organizationName, teamUrl }: TeamEndedEmailProps) => {
    const words = copy[locale];

    return (
        <BaseEmail locale={locale} previewText={words.preview} title={subject(locale, organizationName)}>
            <EmailText>{members === 1 ? words.keepsAlone : fill(words.keepsMany, { members: String(members) })}</EmailText>
            <EmailText>{words.paused}</EmailText>
            <EmailAction href={teamUrl} locale={locale}>
                {words.action}
            </EmailAction>
            <EmailQuiet>{fill(words.why, { organization: organizationName })}</EmailQuiet>
        </BaseEmail>
    );
};

export default TeamEndedEmail;
