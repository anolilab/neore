/** The pages of the legal routes, one export each. In one module, so the first load of the app names one file for all of them. */
import type { FC } from "react";

import InLegalLanguage from "./in-legal-language";
import AgbDe from "./texts/agb-de";
import AgbEn from "./texts/agb-en";
import AuftragsverarbeitungDe from "./texts/auftragsverarbeitung-de";
import AuftragsverarbeitungEn from "./texts/auftragsverarbeitung-en";
import DatenschutzDe from "./texts/datenschutz-de";
import DatenschutzEn from "./texts/datenschutz-en";
import ImpressumDe from "./texts/impressum-de";
import ImpressumEn from "./texts/impressum-en";
import NutzungsrichtlinienDe from "./texts/nutzungsrichtlinien-de";
import NutzungsrichtlinienEn from "./texts/nutzungsrichtlinien-en";
import UnterauftragnehmerDe from "./texts/unterauftragnehmer-de";
import UnterauftragnehmerEn from "./texts/unterauftragnehmer-en";
import WiderrufDe from "./texts/widerruf-de";
import WiderrufEn from "./texts/widerruf-en";

export const Agb: FC = () => <InLegalLanguage de={AgbDe} en={AgbEn} />;
export const Auftragsverarbeitung: FC = () => <InLegalLanguage de={AuftragsverarbeitungDe} en={AuftragsverarbeitungEn} />;
export const Datenschutz: FC = () => <InLegalLanguage de={DatenschutzDe} en={DatenschutzEn} />;
export const Impressum: FC = () => <InLegalLanguage de={ImpressumDe} en={ImpressumEn} />;
export const Nutzungsrichtlinien: FC = () => <InLegalLanguage de={NutzungsrichtlinienDe} en={NutzungsrichtlinienEn} />;
export const Unterauftragnehmer: FC = () => <InLegalLanguage de={UnterauftragnehmerDe} en={UnterauftragnehmerEn} />;
export const Widerruf: FC = () => <InLegalLanguage de={WiderrufDe} en={WiderrufEn} />;
