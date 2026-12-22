import { useLingui } from "@lingui/react/macro";

import { FILE_QUOTE_MAX_BYTES, FILE_QUOTE_MAX_LINES } from "./file-quote";

/** What the person is told about a file quote, said the same where it is picked (the viewer) and where it is taken (the composer). */
export const useFileQuoteMessages = (): { incompleteLine: string; invalid: string; tooLarge: string } => {
    const { t } = useLingui();
    const maxLines = FILE_QUOTE_MAX_LINES;
    const maxKiB = FILE_QUOTE_MAX_BYTES / 1024;

    return {
        incompleteLine: t`The last line is cut off in this preview, so it cannot be quoted. Select the lines above it.`,
        invalid: t`Those lines could not be quoted.`,
        tooLarge: t`Quote up to ${maxLines} lines or ${maxKiB} KiB at a time. Select less and try again.`,
    };
};
