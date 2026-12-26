import type { EmailLocale } from "../locale";
import { BaseEmail, EmailAction, EmailQuiet, EmailText } from "./components/base-email";
import type { Dictionary } from "./components/copy";
import { fillText } from "./components/copy";

/** `{title}` is the title the person wrote for the task, or `lockedTitle` for a chat that is locked. */
interface Words {
    action: string;
    /** What stands for the title of a locked chat: it is not the person's text, so it is worded here. */
    lockedTitle: string;
    quiet: string;
    subject: string;
    text: string;
}

export const copy: Dictionary<Words> = {
    de: {
        action: "In Neore öffnen",
        lockedTitle: "Gesperrter Chat",
        quiet: "Diese E-Mails kannst du in deinen Benachrichtigungseinstellungen ausschalten.",
        subject: "{title} ist fertig",
        text: "Diese Aufgabe ist abgeschlossen. Das Ergebnis ist da.",
    },
    en: {
        action: "Open it in Neore",
        lockedTitle: "Locked chat",
        quiet: "You can turn these emails off in your notification settings.",
        subject: "{title} has finished",
        text: "This task has finished with a result.",
    },
    es: {
        action: "Abrir en Neore",
        lockedTitle: "Chat bloqueado",
        quiet: "Puedes desactivar estos correos en la configuración de notificaciones.",
        subject: "{title} ha terminado",
        text: "Esta tarea ha terminado. El resultado está listo.",
    },
    fr: {
        action: "Ouvrir dans Neore",
        lockedTitle: "Chat verrouillé",
        quiet: "Vous pouvez désactiver ces e-mails dans vos paramètres de notification.",
        subject: "Tâche terminée\u{A0}: {title}",
        text: "Cette tâche est terminée. Le résultat est prêt.",
    },
    it: {
        action: "Apri in Neore",
        lockedTitle: "Chat bloccata",
        quiet: "Puoi disattivare queste email nelle impostazioni delle notifiche.",
        subject: "Attività completata: {title}",
        text: "Questa attività è terminata. Il risultato è pronto.",
    },
    ja: {
        action: "Neore で開く",
        lockedTitle: "ロックされたチャット",
        quiet: "このメールは、通知の設定でオフにできます。",
        subject: "{title} が完了しました",
        text: "タスクが完了しました。結果を確認できます。",
    },
    pl: {
        action: "Otwórz w Neore",
        lockedTitle: "Zablokowany czat",
        quiet: "Te wiadomości możesz wyłączyć w ustawieniach powiadomień.",
        subject: "{title} — zakończono",
        text: "Zadanie zostało ukończone. Wynik jest gotowy.",
    },
    pt: {
        action: "Abrir no Neore",
        lockedTitle: "Chat bloqueado",
        quiet: "Você pode desativar estes e-mails nas configurações de notificações.",
        subject: "Tarefa concluída: {title}",
        text: "Esta tarefa foi concluída. O resultado está pronto.",
    },
    zh: {
        action: "在 Neore 中打开",
        lockedTitle: "已锁定的聊天",
        quiet: "你可以在通知设置中关闭这些邮件。",
        subject: "{title} 已完成",
        text: "这项任务已完成，可以查看结果了。",
    },
};

const shown = (locale: EmailLocale, title: string | null): string => title ?? copy[locale].lockedTitle;

/** The subject: the title on one line, as it was written. `null` for a locked chat. */
export const subject = (locale: EmailLocale, title: string | null): string =>
    fillText(copy[locale].subject, { title: shown(locale, title).replaceAll(/\s+/gu, " ") });

interface TaskOutcomeEmailProps {
    locale: EmailLocale;
    /** What the person called the task; `null` for a locked chat, which is not named in a mail. */
    title: string | null;
    url: string;
}

const TaskOutcomeEmail = ({ locale, title, url }: TaskOutcomeEmailProps) => {
    const words = copy[locale];
    const name = shown(locale, title);

    return (
        <BaseEmail locale={locale} previewText={fillText(words.subject, { title: name })} title={name}>
            <EmailText>{words.text}</EmailText>
            <EmailAction href={url} locale={locale}>
                {words.action}
            </EmailAction>
            <EmailQuiet>{words.quiet}</EmailQuiet>
        </BaseEmail>
    );
};

export default TaskOutcomeEmail;
