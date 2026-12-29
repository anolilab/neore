import { useState } from "react";

import { changedFields, withOwnChanges } from "../lib/newer-version";

interface NewerVersionOptions<Row, Values> {
    /** The row as the board has it now. */
    latest: Row | undefined;
    /** The row the form was opened on; none for a new one. */
    opened: Row | null | undefined;
    /** Fills the form with these values. */
    show: (values: Values) => void;
    toValues: (row: Row) => Values;
    values: Values;
}

/** Tells an open form that its row was saved elsewhere meanwhile, and brings that version together with what the person typed. */
const useNewerVersion = <Row extends { revision?: string }, Values extends object>({
    latest,
    opened,
    show,
    toValues,
    values,
}: NewerVersionOptions<Row, Values>) => {
    // The version the form stands on, and its values: what the person changed is told from these.
    const [base, setBase] = useState(() => {
        return { row: opened, values };
    });
    // Set once a newer version was brought in: the form shows it or the person's own, and the other one waits here.
    const [versions, setVersions] = useState<{ isNewerShown: boolean; other: Values }>();

    const isOutdated = base.row?.revision !== undefined && latest !== undefined && latest.revision !== base.row.revision;
    const newer = isOutdated ? toValues(latest) : undefined;

    // Without a change of their own the two are one, and there is nothing to switch to.
    const hasOwnVersion = versions !== undefined && changedFields(values, versions.other).size > 0;
    let shown: "newer" | "own" | undefined;

    if (hasOwnVersion) {
        shown = versions.isNewerShown ? "newer" : "own";
    }

    const showNewer = () => {
        if (newer === undefined) {
            return;
        }

        const earlier = versions === undefined ? newer : withOwnChanges(newer, base.values, versions.other);

        setVersions({ isNewerShown: true, other: withOwnChanges(earlier, base.values, values) });
        setBase({ row: latest, values: newer });
        show(newer);
    };

    const switchVersion = () => {
        if (versions === undefined) {
            return;
        }

        setVersions({ isNewerShown: !versions.isNewerShown, other: values });
        show(versions.other);
    };

    return { base: base.row, changed: newer && changedFields(base.values, newer), showNewer, shown, switchVersion };
};

export default useNewerVersion;
