import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

/** The keys of an agent's diff, for a screen reader: what holds the diff, or several of them, is described by it. */
const ReviewKeysHint: FC<{ id: string }> = ({ id }) => {
    const { t } = useLingui();

    return (
        <p className="sr-only" id={id}>
            {t`Press J or K for the next or previous change, N or P for the next or previous file.`}
        </p>
    );
};

export default ReviewKeysHint;
