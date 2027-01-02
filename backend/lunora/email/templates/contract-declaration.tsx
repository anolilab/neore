import type { ReactNode } from "react";

import type { EmailLocale } from "../locale";
import { BaseEmail, EmailQuiet, EmailText } from "./components/base-email";
import type { Dictionary } from "./components/copy";
import { fill, formatDate } from "./components/copy";

/** `{email}` in `notYou` is our address. */
interface Words {
    cancel: string;
    contract: string;
    earliest: string;
    email: string;
    endDate: string;
    intro: string;
    kind: string;
    name: string;
    nextCancel: string;
    nextWithdraw: string;
    notYou: string;
    reason: string;
    received: string;
    reference: string;
    terminate: string;
    titleCancel: string;
    titleWithdraw: string;
    withdraw: string;
}

export const copy: Dictionary<Words> = {
    de: {
        cancel: "Kündigung",
        contract: "Vertrag",
        earliest: "zum nächstmöglichen Zeitpunkt",
        email: "E-Mail-Adresse",
        endDate: "Soll enden am",
        intro: "Diese E-Mail bestätigt den Eingang mit Inhalt, Datum und Uhrzeit. Bewahre sie auf.",
        kind: "Art der Erklärung",
        name: "Name",
        nextCancel:
            "Wir veranlassen die Kündigung bei Creem, dem Verkäufer der bezahlten Tarife. Hast du ordentlich gekündigt, kannst du deinen Tarif bis zum Ende der bezahlten Zeit nutzen.",
        nextWithdraw:
            "Wir geben den Widerruf an Creem weiter, den Verkäufer der bezahlten Tarife. Creem ist für die Rückzahlung zuständig; die gesetzliche Frist dafür beträgt 14 Tage.",
        notYou: "Hast du das nicht abgeschickt? Dann schreib uns an {email}, damit wir nichts ausführen.",
        reason: "Grund",
        received: "Eingegangen am",
        reference: "Vorgangsnummer",
        terminate: "Kündigung aus wichtigem Grund",
        titleCancel: "Wir haben deine Kündigung erhalten",
        titleWithdraw: "Wir haben deinen Widerruf erhalten",
        withdraw: "Widerruf",
    },
    en: {
        cancel: "Cancellation",
        contract: "Contract",
        earliest: "at the earliest possible time",
        email: "Email address",
        endDate: "To end on",
        intro: "This email confirms what we received, with its content, date and time. Please keep it.",
        kind: "Kind of declaration",
        name: "Name",
        nextCancel:
            "We arrange the cancellation with Creem, the seller of the paid plans. Unless you cancelled for an important reason, you can use your plan until the end of the time you have paid for.",
        nextWithdraw:
            "We pass the withdrawal on to Creem, the seller of the paid plans. Creem is responsible for the refund; the statutory period for it is 14 days.",
        notYou: "You did not send this? Write to us at {email}, so that we do not act on it.",
        reason: "Reason",
        received: "Received on",
        reference: "Reference",
        terminate: "Cancellation for an important reason",
        titleCancel: "We have received your cancellation",
        titleWithdraw: "We have received your withdrawal",
        withdraw: "Withdrawal",
    },
    es: {
        cancel: "Cancelación",
        contract: "Contrato",
        earliest: "lo antes posible",
        email: "Correo electrónico",
        endDate: "Debe terminar el",
        intro: "Este correo confirma la recepción, con el contenido, la fecha y la hora. Guárdalo.",
        kind: "Tipo de declaración",
        name: "Nombre",
        nextCancel:
            "Tramitamos la cancelación con Creem, el vendedor de los planes de pago. Salvo que hayas cancelado por un motivo grave, puedes usar tu plan hasta el final del periodo pagado.",
        nextWithdraw: "Enviamos el desistimiento a Creem, el vendedor de los planes de pago. Creem es responsable del reembolso; el plazo legal es de 14 días.",
        notYou: "¿No lo has enviado tú? Escríbenos a {email} para que no lo tramitemos.",
        reason: "Motivo",
        received: "Recibido el",
        reference: "Referencia",
        terminate: "Cancelación por motivo grave",
        titleCancel: "Hemos recibido tu cancelación",
        titleWithdraw: "Hemos recibido tu desistimiento",
        withdraw: "Desistimiento",
    },
    fr: {
        cancel: "Résiliation",
        contract: "Contrat",
        earliest: "dès que possible",
        email: "Adresse e-mail",
        endDate: "Doit prendre fin le",
        intro: "Cet e-mail confirme la réception, avec le contenu, la date et l’heure. Conservez-le.",
        kind: "Type de déclaration",
        name: "Nom",
        nextCancel:
            "Nous faisons exécuter la résiliation par Creem, le vendeur des forfaits payants. Sauf résiliation pour motif grave, vous pouvez utiliser votre forfait jusqu’à la fin de la période payée.",
        nextWithdraw:
            "Nous transmettons la rétractation à Creem, le vendeur des forfaits payants. Creem est responsable du remboursement ; le délai légal est de 14 jours.",
        notYou: "Vous n’avez pas envoyé cette demande ? Écrivez-nous à {email} pour que nous n’y donnions pas suite.",
        reason: "Motif",
        received: "Reçu le",
        reference: "Référence",
        terminate: "Résiliation pour motif grave",
        titleCancel: "Nous avons reçu votre résiliation",
        titleWithdraw: "Nous avons reçu votre rétractation",
        withdraw: "Rétractation",
    },
    it: {
        cancel: "Disdetta",
        contract: "Contratto",
        earliest: "il prima possibile",
        email: "Indirizzo email",
        endDate: "Deve terminare il",
        intro: "Questa email conferma la ricezione, con contenuto, data e ora. Conservala.",
        kind: "Tipo di dichiarazione",
        name: "Nome",
        nextCancel:
            "Avviamo la disdetta presso Creem, il venditore dei piani a pagamento. Salvo disdetta per giusta causa, puoi usare il piano fino alla fine del periodo pagato.",
        nextWithdraw:
            "Inoltriamo il recesso a Creem, il venditore dei piani a pagamento. Creem è responsabile del rimborso; il termine di legge è di 14 giorni.",
        notYou: "Non l’hai inviata tu? Scrivici a {email}, così non procediamo.",
        reason: "Motivo",
        received: "Ricevuto il",
        reference: "Riferimento",
        terminate: "Disdetta per giusta causa",
        titleCancel: "Abbiamo ricevuto la tua disdetta",
        titleWithdraw: "Abbiamo ricevuto il tuo recesso",
        withdraw: "Recesso",
    },
    ja: {
        cancel: "解約",
        contract: "契約",
        earliest: "できるだけ早い時点",
        email: "メールアドレス",
        endDate: "終了希望日",
        intro: "このメールは、受け付けた内容と日時を確認するものです。大切に保管してください。",
        kind: "申し出の種類",
        name: "お名前",
        nextCancel:
            "有料プランの販売者である Creem に解約の手続きを依頼します。重大な理由による解約の場合を除き、お支払い済みの期間の終わりまでプランをご利用いただけます。",
        nextWithdraw: "有料プランの販売者である Creem に撤回を伝えます。返金は Creem が行い、法律上の期限は 14 日です。",
        notYou: "お心当たりがない場合は {email} までご連絡ください。手続きを止めます。",
        reason: "理由",
        received: "受付日時",
        reference: "受付番号",
        terminate: "重大な理由による解約",
        titleCancel: "解約のお申し出を受け付けました",
        titleWithdraw: "契約の撤回を受け付けました",
        withdraw: "契約の撤回",
    },
    pl: {
        cancel: "Wypowiedzenie",
        contract: "Umowa",
        earliest: "w najbliższym możliwym terminie",
        email: "Adres e-mail",
        endDate: "Ma się zakończyć",
        intro: "Ta wiadomość potwierdza otrzymanie, z treścią, datą i godziną. Zachowaj ją.",
        kind: "Rodzaj oświadczenia",
        name: "Imię i nazwisko",
        nextCancel:
            "Zlecamy wypowiedzenie firmie Creem, sprzedawcy płatnych planów. Jeśli nie było to wypowiedzenie z ważnego powodu, możesz korzystać z planu do końca opłaconego okresu.",
        nextWithdraw: "Przekazujemy odstąpienie firmie Creem, sprzedawcy płatnych planów. Za zwrot odpowiada Creem; ustawowy termin wynosi 14 dni.",
        notYou: "To nie Ty? Napisz do nas na {email}, a nie podejmiemy żadnych działań.",
        reason: "Powód",
        received: "Otrzymano",
        reference: "Numer sprawy",
        terminate: "Wypowiedzenie z ważnego powodu",
        titleCancel: "Otrzymaliśmy Twoje wypowiedzenie",
        titleWithdraw: "Otrzymaliśmy Twoje odstąpienie od umowy",
        withdraw: "Odstąpienie od umowy",
    },
    pt: {
        cancel: "Cancelamento",
        contract: "Contrato",
        earliest: "o quanto antes",
        email: "Endereço de e-mail",
        endDate: "Deve terminar em",
        intro: "Este e-mail confirma o recebimento, com conteúdo, data e hora. Guarde-o.",
        kind: "Tipo de declaração",
        name: "Nome",
        nextCancel:
            "Providenciamos o cancelamento com a Creem, a vendedora dos planos pagos. Exceto em caso de motivo grave, você pode usar o plano até o fim do período pago.",
        nextWithdraw: "Encaminhamos a desistência à Creem, a vendedora dos planos pagos. A Creem é responsável pelo reembolso; o prazo legal é de 14 dias.",
        notYou: "Não foi você? Escreva para {email} para que não façamos nada.",
        reason: "Motivo",
        received: "Recebido em",
        reference: "Referência",
        terminate: "Cancelamento por motivo grave",
        titleCancel: "Recebemos o seu cancelamento",
        titleWithdraw: "Recebemos a sua desistência",
        withdraw: "Desistência",
    },
    zh: {
        cancel: "取消",
        contract: "合同",
        earliest: "尽可能早",
        email: "邮箱地址",
        endDate: "希望结束日期",
        intro: "这封邮件确认我们收到的内容、日期和时间。请妥善保存。",
        kind: "声明类型",
        name: "姓名",
        nextCancel: "我们会请付费方案的销售方 Creem 办理取消。除非因重大原因取消，你可以使用方案直到已付费期限结束。",
        nextWithdraw: "我们会把撤回声明转交给付费方案的销售方 Creem。退款由 Creem 负责，法定期限为 14 天。",
        notYou: "不是你发送的？请写信至 {email}，我们就不会处理。",
        reason: "原因",
        received: "收到时间",
        reference: "编号",
        terminate: "因重大原因取消",
        titleCancel: "我们已收到你的取消申请",
        titleWithdraw: "我们已收到你的撤回声明",
        withdraw: "撤回合同",
    },
};

export interface ContractDeclaration {
    contract: string;
    createdAt: number;
    email: string;
    /** `YYYY-MM-DD`. */
    endDate?: string;
    kind: "cancel" | "terminate" | "withdraw";
    name: string;
    reason?: string;
    reference: string;
}

/** Where questions about a contract go. The imprint and the terms name the same address. */
const CONTACT = "security@neore.ai";

const titleOf = (locale: EmailLocale, { kind }: Pick<ContractDeclaration, "kind">): string =>
    copy[locale][kind === "withdraw" ? "titleWithdraw" : "titleCancel"];

export const subject = (locale: EmailLocale, declaration: Pick<ContractDeclaration, "kind" | "reference">): string =>
    `${titleOf(locale, declaration)} (${declaration.reference})`;

/** The moment of receipt in German time, to the second and with the zone: it is what a deadline is measured against. */
const formatReceipt = (locale: EmailLocale, time: number): string =>
    new Intl.DateTimeFormat(locale, {
        day: "numeric",
        hour: "2-digit",
        hourCycle: "h23",
        minute: "2-digit",
        month: "long",
        second: "2-digit",
        timeZone: "Europe/Berlin",
        timeZoneName: "shortOffset",
        year: "numeric",
    }).format(time);

interface ContractDeclarationEmailProps {
    declaration: ContractDeclaration;
    locale: EmailLocale;
    /** Only in the copy an administrator gets. */
    operatorNote?: string;
}

const ContractDeclarationEmail = ({ declaration, locale, operatorNote }: ContractDeclarationEmailProps) => {
    const words = copy[locale];
    const title = titleOf(locale, declaration);
    const isWithdrawal = declaration.kind === "withdraw";
    const facts: [string, ReactNode][] = [
        [words.received, formatReceipt(locale, declaration.createdAt)],
        [words.reference, declaration.reference],
        [words.kind, words[declaration.kind]],
        [words.name, declaration.name],
        [words.email, declaration.email],
        [words.contract, declaration.contract],
        ...(declaration.reason === undefined ? [] : [[words.reason, declaration.reason] satisfies [string, ReactNode]]),
        ...(isWithdrawal
            ? []
            : [
                  [
                      words.endDate,
                      declaration.endDate === undefined ? words.earliest : formatDate(locale, Date.parse(`${declaration.endDate}T00:00:00Z`)),
                  ] satisfies [string, ReactNode],
              ]),
    ];

    return (
        <BaseEmail locale={locale} previewText={words.intro} title={title}>
            {operatorNote !== undefined && <EmailText>{operatorNote}</EmailText>}
            <EmailText>{words.intro}</EmailText>
            {facts.map(([label, value]) => (
                <EmailText key={label}>
                    <strong>{label}:</strong> {value}
                </EmailText>
            ))}
            <EmailText>{isWithdrawal ? words.nextWithdraw : words.nextCancel}</EmailText>
            <EmailQuiet>{fill(words.notYou, { email: CONTACT })}</EmailQuiet>
        </BaseEmail>
    );
};

export default ContractDeclarationEmail;
