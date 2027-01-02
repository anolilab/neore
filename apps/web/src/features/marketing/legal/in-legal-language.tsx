import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

import { legalLanguageOf } from "./legal-documents";

/** The German text for a German reader, and the English one for everybody else. */
const InLegalLanguage: FC<{ de: FC; en: FC }> = ({ de: German, en: English }) => {
    const { i18n } = useLingui();

    return legalLanguageOf(i18n.locale) === "de" ? <German /> : <English />;
};

export default InLegalLanguage;
