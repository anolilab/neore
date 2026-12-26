import type { Dictionary } from "./copy";

/** The words every mail shares: its footer and the line under the button. The legal pages exist in German only; the links keep their address. */
export interface FrameWords {
    /** The footer, with `{privacy}` and `{imprint}` where the two links go. */
    footer: string;
    imprint: string;
    /** Before the address the button leads to, for a client that shows no button. */
    openAddress: string;
    privacy: string;
}

export const FRAME_COPY: Dictionary<FrameWords> = {
    de: { footer: "Gesendet von Neore. {privacy} und {imprint}", imprint: "Impressum", openAddress: "Oder öffne diese Adresse:", privacy: "Datenschutz" },
    en: { footer: "Sent by Neore. {privacy} and {imprint}", imprint: "imprint", openAddress: "Or open this address:", privacy: "Privacy" },
    es: { footer: "Enviado por Neore. {privacy} y {imprint}", imprint: "aviso legal", openAddress: "O abre esta dirección:", privacy: "Privacidad" },
    fr: {
        footer: "Envoyé par Neore. {privacy} et {imprint}",
        imprint: "mentions légales",
        openAddress: "Ou ouvrez cette adresse\u{A0}:",
        privacy: "Confidentialité",
    },
    it: { footer: "Inviato da Neore. {privacy} e {imprint}", imprint: "note legali", openAddress: "Oppure apri questo indirizzo:", privacy: "Privacy" },
    ja: {
        footer: "Neore から送信されました。{privacy} と {imprint}",
        imprint: "運営者情報",
        openAddress: "または、次のアドレスを開いてください：",
        privacy: "プライバシー",
    },
    pl: { footer: "Wysłane przez Neore. {privacy} i {imprint}", imprint: "nota prawna", openAddress: "Lub otwórz ten adres:", privacy: "Prywatność" },
    pt: { footer: "Enviado pelo Neore. {privacy} e {imprint}", imprint: "aviso legal", openAddress: "Ou abra este endereço:", privacy: "Privacidade" },
    zh: { footer: "由 Neore 发送。{privacy} 和 {imprint}", imprint: "法律声明", openAddress: "或者打开这个地址：", privacy: "隐私" },
};
