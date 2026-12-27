import { useMemo } from "react";

import type { DiffLineTokens } from "../utils/diff-highlight";
import { highlightDiff } from "../utils/diff-highlight";
import useStreamdownAppearance from "./use-streamdown-appearance";

/** The tokens of each line of a patch, in the person's code theme. Worked out again only for another patch, file or theme. */
const useDiffHighlight = (patch: string, path?: string): ReadonlyArray<DiffLineTokens> => {
    const { shikiTheme } = useStreamdownAppearance();

    return useMemo(() => highlightDiff(patch, path, shikiTheme), [patch, path, shikiTheme]);
};

export default useDiffHighlight;
