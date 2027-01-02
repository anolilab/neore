/** The line for a background command's report, which woke the chat, in the phone's own languages. English is the fallback. */
import { pickByLocale } from "@/notifications/approval-category";

const TEXT = {
    de: "Ein Befehl auf deinem Computer ist beendet",
    en: "A command on your computer ended",
    es: "Ha terminado un comando en tu ordenador",
    fr: "Une commande sur votre ordinateur est terminée",
    it: "Un comando sul tuo computer è terminato",
    ja: "お使いのコンピュータでコマンドが終了しました",
    pl: "Polecenie na twoim komputerze zakończyło się",
    pt: "Um comando no seu computador terminou",
    zh: "您电脑上的一个命令已结束",
};

export const commandEndedText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): string => pickByLocale(TEXT, locale);
