import { useEffect, useMemo, useState } from "react";

import { diffFileLink, pathAnchor, pullPage } from "./deep-links";

/** What a patch was compared at: the head commit and the base branch. */
export interface DiffRevision {
    base: string;
    /** The base branch's commit, when known: a patch with none (unverified) is not the current comparison once the current one has it. */
    // eslint-disable-next-line sonarjs/no-redundant-optional -- a patch can carry no verified base commit
    baseSha?: string | undefined;
    sha: string;
}

/**
 * The host's anchor for a file's block (a hash, so it is worked out once per path, not on a click: a clipboard write must
 * follow the click without waiting). `undefined` until it is known, and for good where the browser cannot hash.
 */
export const usePathAnchor = (path: string, pullUrl: string): string | undefined => {
    const form = pullPage(pullUrl)?.form;
    const [known, setKnown] = useState<{ anchor: string | undefined; form: string | undefined; path: string } | undefined>();

    useEffect(() => {
        let current = true;

        pathAnchor(path, form)
            .then((anchor) => {
                if (current) {
                    setKnown({ anchor, form, path });
                }

                return anchor;
            })
            .catch(() => undefined);

        return () => {
            current = false;
        };
    }, [form, path]);

    return known?.path === path && known.form === form ? known.anchor : undefined;
};

/**
 * The link every line of one file's diff shares, worked out once per path and pull request, not once per line and render.
 * `undefined` until the anchor is known, and for good where no link can be built. Also `undefined` while the patch on screen is
 * an earlier revision's (another head, or another base branch than the pull request has now): the host's files page shows the
 * current comparison, so a line number of the older patch can name another line there, or none.
 */
export const useDiffFileLink = (path: string, pullUrl: string, patch: DiffRevision, current: DiffRevision, stale = false): string | undefined => {
    const anchor = usePathAnchor(path, pullUrl);
    const same =
        !stale &&
        patch.sha === current.sha &&
        patch.base === current.base &&
        patch.baseSha !== undefined &&
        patch.baseSha !== "" &&
        patch.baseSha === current.baseSha;

    return useMemo(() => (anchor === undefined || !same ? undefined : diffFileLink(pullUrl, anchor)), [anchor, same, pullUrl]);
};
