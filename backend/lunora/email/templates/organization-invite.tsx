import type { EmailLocale } from "../locale";
import { BaseEmail, EmailAction, EmailQuiet, EmailText } from "./components/base-email";
import type { Dictionary } from "./components/copy";
import { fill, fillText, formatDays } from "./components/copy";

/**
 * `{inviter}`, `{email}`, `{organization}`, `{role}` and `{to}` are what people wrote: inserted as text. `{duration}` is how long
 * the invitation is open, in the plural form of the language.
 */
interface Words {
    action: string;
    /** Used for the line of text when the invitee is a plain member. */
    invite: string;
    /** Who the invitation is from when the inviter has no name. */
    inviterFallback: string;
    /** The same with the role named. */
    inviteWithRole: string;
    preview: string;
    roles: { admin: string; owner: string };
    subject: string;
    title: string;
    toLine: string;
}

export const copy: Dictionary<Words> = {
    de: {
        action: "Einladung annehmen",
        invite: "{inviter} ({email}) lädt dich in die Organisation {organization} ein. Die Einladung gilt {duration}.",
        inviterFallback: "Ein Team-Administrator",
        inviteWithRole: "{inviter} ({email}) lädt dich als {role} in die Organisation {organization} ein. Die Einladung gilt {duration}.",
        preview: "{inviter} lädt dich ein, {organization} beizutreten",
        roles: { admin: "Administrator", owner: "Inhaber" },
        subject: "{inviter} lädt dich ein, {organization} beizutreten",
        title: "{organization} beitreten",
        toLine: "Diese Einladung gilt für {to}. Wenn du sie nicht erwartet hast, kannst du diese E-Mail ignorieren.",
    },
    en: {
        action: "Accept invitation",
        invite: "{inviter} ({email}) has invited you to join the organization {organization}. The invitation expires in {duration}.",
        inviterFallback: "Team Admin",
        inviteWithRole: "{inviter} ({email}) has invited you to join the organization {organization} as {role}. The invitation expires in {duration}.",
        preview: "{inviter} has invited you to join {organization}",
        roles: { admin: "admin", owner: "owner" },
        subject: "{inviter} invited you to join {organization}",
        title: "Join {organization}",
        toLine: "This invitation is for {to}. If you were not expecting it, you can ignore this email.",
    },
    es: {
        action: "Aceptar invitación",
        invite: "{inviter} ({email}) te invita a unirte a la organización {organization}. La invitación caduca en {duration}.",
        inviterFallback: "Un administrador del equipo",
        inviteWithRole: "{inviter} ({email}) te invita a unirte a la organización {organization} como {role}. La invitación caduca en {duration}.",
        preview: "{inviter} te invita a unirte a {organization}",
        roles: { admin: "admin", owner: "propietario" },
        subject: "{inviter} te invita a unirte a {organization}",
        title: "Únete a {organization}",
        toLine: "Esta invitación es para {to}. Si no la esperabas, puedes ignorar este correo.",
    },
    fr: {
        action: "Accepter l’invitation",
        invite: "{inviter} ({email}) vous invite à rejoindre l’organisation {organization}. L’invitation expire dans {duration}.",
        inviterFallback: "Un administrateur de l’équipe",
        inviteWithRole: "{inviter} ({email}) vous invite à rejoindre l’organisation {organization} avec le rôle {role}. L’invitation expire dans {duration}.",
        preview: "{inviter} vous invite à rejoindre {organization}",
        roles: { admin: "admin", owner: "propriétaire" },
        subject: "{inviter} vous invite à rejoindre {organization}",
        title: "Rejoindre {organization}",
        toLine: "Cette invitation est destinée à {to}. Si vous ne l’attendiez pas, vous pouvez ignorer cet e-mail.",
    },
    it: {
        action: "Accetta l’invito",
        invite: "{inviter} ({email}) ti invita a unirti all’organizzazione {organization}. L’invito scade tra {duration}.",
        inviterFallback: "Un amministratore del team",
        inviteWithRole: "{inviter} ({email}) ti invita a unirti all’organizzazione {organization} come {role}. L’invito scade tra {duration}.",
        preview: "{inviter} ti invita a unirti a {organization}",
        roles: { admin: "admin", owner: "proprietario" },
        subject: "{inviter} ti invita a unirti a {organization}",
        title: "Unisciti a {organization}",
        toLine: "Questo invito è per {to}. Se non te lo aspettavi, puoi ignorare questa email.",
    },
    ja: {
        action: "招待を承諾",
        invite: "{inviter}（{email}）さんから、組織「{organization}」に招待されています。招待の有効期間は{duration}間です。",
        inviterFallback: "チーム管理者",
        inviteWithRole: "{inviter}（{email}）さんから、{role}として組織「{organization}」に招待されています。招待の有効期間は{duration}間です。",
        preview: "{inviter} さんから {organization} への招待",
        roles: { admin: "管理者", owner: "オーナー" },
        subject: "{inviter} さんから {organization} への招待",
        title: "{organization} に参加",
        toLine: "この招待は {to} 宛てです。心当たりがない場合は、このメールを無視してください。",
    },
    pl: {
        action: "Przyjmij zaproszenie",
        invite: "{inviter} ({email}) zaprasza Cię do organizacji {organization}. Zaproszenie wygaśnie za {duration}.",
        inviterFallback: "Administrator zespołu",
        inviteWithRole: "{inviter} ({email}) zaprasza Cię do organizacji {organization} jako {role}. Zaproszenie wygaśnie za {duration}.",
        preview: "{inviter} zaprasza Cię do {organization}",
        roles: { admin: "administrator", owner: "właściciel" },
        subject: "{inviter} zaprasza Cię do {organization}",
        title: "Dołącz do {organization}",
        toLine: "To zaproszenie jest dla {to}. Jeśli go się nie spodziewasz, możesz zignorować tę wiadomość.",
    },
    pt: {
        action: "Aceitar convite",
        invite: "{inviter} ({email}) convidou você para participar da organização {organization}. O convite expira em {duration}.",
        inviterFallback: "Um administrador da equipe",
        inviteWithRole: "{inviter} ({email}) convidou você para participar da organização {organization} como {role}. O convite expira em {duration}.",
        preview: "{inviter} convidou você para participar de {organization}",
        roles: { admin: "admin", owner: "proprietário" },
        subject: "{inviter} convidou você para participar de {organization}",
        title: "Participe de {organization}",
        toLine: "Este convite é para {to}. Se você não o esperava, pode ignorar este e-mail.",
    },
    zh: {
        action: "接受邀请",
        invite: "{inviter}（{email}）邀请你加入组织 {organization}。邀请将在 {duration}后失效。",
        inviterFallback: "团队管理员",
        inviteWithRole: "{inviter}（{email}）邀请你以{role}身份加入组织 {organization}。邀请将在 {duration}后失效。",
        preview: "{inviter} 邀请你加入 {organization}",
        roles: { admin: "管理员", owner: "所有者" },
        subject: "{inviter} 邀请你加入 {organization}",
        title: "加入 {organization}",
        toLine: "这个邀请发给 {to}。如果你没想到会收到这封邀请，可以忽略这封邮件。",
    },
};

/** A role we have a word for is worded in the reader's language; any other role is shown as it was written. A plain member needs no mention. */
const roleLabel = (locale: EmailLocale, role: string): string | undefined => {
    if (role === "member") {
        return undefined;
    }

    const { roles } = copy[locale];

    return role === "owner" || role === "admin" ? roles[role] : role;
};

const inviterName = (locale: EmailLocale, name: string): string => (name.trim() === "" ? copy[locale].inviterFallback : name);

export const subject = (locale: EmailLocale, { inviterName: name, organizationName }: { inviterName: string; organizationName: string }): string =>
    // One line, whatever was typed: a line break in a subject is refused when the mail is sent.
    fillText(copy[locale].subject, { inviter: inviterName(locale, name), organization: organizationName }).replaceAll(/\s+/gu, " ");

interface OrganizationInviteEmailProps {
    acceptUrl: string;
    /** Days the invitation stays open. */
    expiresInDays: number;
    inviterEmail: string;
    /** Empty when the inviter has no name. */
    inviterName: string;
    locale: EmailLocale;
    organizationName: string;
    role?: string;
    to: string;
}

const OrganizationInviteEmail = ({
    acceptUrl,
    expiresInDays,
    inviterEmail,
    inviterName: name,
    locale,
    organizationName,
    role = "member",
    to,
}: OrganizationInviteEmailProps) => {
    const words = copy[locale];
    const inviter = inviterName(locale, name);
    const label = roleLabel(locale, role);
    const values = {
        duration: formatDays(locale, expiresInDays),
        email: inviterEmail,
        inviter,
        organization: <strong>{organizationName}</strong>,
        role: label ?? "",
    };

    return (
        <BaseEmail
            locale={locale}
            previewText={fillText(words.preview, { inviter, organization: organizationName })}
            title={fillText(words.title, { organization: organizationName })}
        >
            <EmailText>{fill(label === undefined ? words.invite : words.inviteWithRole, values)}</EmailText>
            <EmailAction href={acceptUrl} locale={locale}>
                {words.action}
            </EmailAction>
            <EmailQuiet>{fill(words.toLine, { to })}</EmailQuiet>
        </BaseEmail>
    );
};

export default OrganizationInviteEmail;
