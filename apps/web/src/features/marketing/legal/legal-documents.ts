/**
 * The legal pages, in the two languages they are written in. The German text is the one that counts; every other language of the app
 * reads the English translation.
 */
export type LegalLanguage = "de" | "en";

interface LegalDocument {
    description: string;
    title: string;
}

export const LEGAL_DOCUMENTS = {
    "/agb": {
        de: { description: "Die Bedingungen für die Nutzung von Neore, im kostenlosen Tarif und in den bezahlten.", title: "AGB" },
        en: { description: "The terms for using Neore, on the free plan and on the paid ones.", title: "Terms of Service" },
    },
    "/auftragsverarbeitung": {
        de: { description: "Vertrag nach Art. 28 DSGVO für Unternehmen, die Neore nutzen.", title: "Auftragsverarbeitung" },
        en: { description: "Agreement under Art. 28 GDPR for businesses that use Neore.", title: "Data processing agreement" },
    },
    "/datenschutz": {
        de: {
            description: "Datenschutzerklärung für Neore Chat. Informationen zur Verarbeitung personenbezogener Daten gemäß DSGVO.",
            title: "Datenschutzerklärung",
        },
        en: { description: "How Neore Chat processes personal data under the GDPR.", title: "Privacy policy" },
    },
    "/impressum": {
        de: { description: "Impressum und Angaben gemäß § 5 DDG für Neore Chat.", title: "Impressum" },
        en: { description: "Who is behind Neore Chat, and how to reach them.", title: "Imprint" },
    },
    "/nutzungsrichtlinien": {
        de: { description: "Was mit Neore erlaubt ist und was nicht.", title: "Nutzungsrichtlinien" },
        en: { description: "What is allowed with Neore and what is not.", title: "Acceptable use policy" },
    },
    "/unterauftragnehmer": {
        de: { description: "Die Anbieter, die Daten für Neore verarbeiten können.", title: "Unterauftragnehmer" },
        en: { description: "The providers that can process data for Neore.", title: "Sub-processors" },
    },
    "/widerruf": {
        de: { description: "Das Widerrufsrecht für Verbraucher beim Kauf eines bezahlten Tarifs, mit Muster-Formular.", title: "Widerrufsbelehrung" },
        en: { description: "The consumer’s right of withdrawal when buying a paid plan, with a model form.", title: "Right of withdrawal" },
    },
} as const satisfies Record<string, Record<LegalLanguage, LegalDocument>>;

export type LegalPath = keyof typeof LEGAL_DOCUMENTS;

export const legalLanguageOf = (locale: string): LegalLanguage => (locale === "de" ? "de" : "en");
