import { pickByLocale } from "@/notifications/approval-category";

const en = {
    failed: "Your time zone could not be changed. Try again.",
    keep: "Keep {zone}",
    offer: "This phone is in the time zone {device}. Your account uses {saved}. Schedules that follow your time zone move when you switch.",
    switchZone: "Switch",
    updated: "Your time zone is now {device}.",
};

export type TravelText = typeof en;

const TEXT = {
    de: {
        failed: "Ihre Zeitzone konnte nicht geändert werden. Versuchen Sie es erneut.",
        keep: "{zone} behalten",
        offer: "Dieses Telefon befindet sich in der Zeitzone {device}. Ihr Konto verwendet {saved}. Zeitpläne, die Ihrer Zeitzone folgen, verschieben sich, wenn Sie wechseln.",
        switchZone: "Wechseln",
        updated: "Ihre Zeitzone ist jetzt {device}.",
    },
    en,
    es: {
        failed: "No se pudo cambiar tu zona horaria. Inténtalo de nuevo.",
        keep: "Mantener {zone}",
        offer: "Este teléfono está en la zona horaria {device}. Tu cuenta usa {saved}. Las programaciones que siguen tu zona horaria se mueven cuando cambias.",
        switchZone: "Cambiar",
        updated: "Tu zona horaria es ahora {device}.",
    },
    fr: {
        failed: "Votre fuseau horaire n’a pas pu être modifié. Réessayez.",
        keep: "Garder {zone}",
        offer: "Ce téléphone est dans le fuseau horaire {device}. Votre compte utilise {saved}. Les planifications qui suivent votre fuseau horaire se décalent quand vous changez.",
        switchZone: "Changer",
        updated: "Votre fuseau horaire est maintenant {device}.",
    },
    it: {
        failed: "Non è stato possibile cambiare il tuo fuso orario. Riprova.",
        keep: "Mantieni {zone}",
        offer: "Questo telefono è nel fuso orario {device}. Il tuo account usa {saved}. Le pianificazioni che seguono il tuo fuso orario si spostano quando lo cambi.",
        switchZone: "Cambia",
        updated: "Il tuo fuso orario è ora {device}.",
    },
    ja: {
        failed: "タイムゾーンを変更できませんでした。もう一度お試しください。",
        keep: "{zone} のままにする",
        offer: "この電話は {device} のタイムゾーンにあります。アカウントは {saved} を使用しています。切り替えると、あなたのタイムゾーンに追従するスケジュールも移動します。",
        switchZone: "切り替える",
        updated: "タイムゾーンは {device} になりました。",
    },
    pl: {
        failed: "Nie udało się zmienić Twojej strefy czasowej. Spróbuj ponownie.",
        keep: "Zostaw {zone}",
        offer: "Ten telefon jest w strefie czasowej {device}. Twoje konto używa strefy {saved}. Po zmianie przesuną się harmonogramy zgodne z Twoją strefą czasową.",
        switchZone: "Zmień",
        updated: "Twoja strefa czasowa to teraz {device}.",
    },
    pt: {
        failed: "Não foi possível alterar seu fuso horário. Tente novamente.",
        keep: "Manter {zone}",
        offer: "Este telefone está no fuso horário {device}. Sua conta usa {saved}. As programações que seguem seu fuso horário mudam quando você troca.",
        switchZone: "Mudar",
        updated: "Seu fuso horário agora é {device}.",
    },
    zh: {
        failed: "无法更改你的时区。请重试。",
        keep: "保留 {zone}",
        offer: "此手机位于时区 {device}。你的账户使用 {saved}。切换后，跟随你时区的计划也会随之调整。",
        switchZone: "切换",
        updated: "你的时区现在是 {device}。",
    },
} satisfies Record<string, TravelText>;

export const travelText = (locale: string | undefined = new Intl.DateTimeFormat().resolvedOptions().locale): TravelText => pickByLocale(TEXT, locale);
