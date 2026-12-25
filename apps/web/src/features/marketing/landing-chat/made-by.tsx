import { Trans } from "@lingui/react/macro";
import type { FC } from "react";

export const REPOSITORY_URL = "https://github.com/anolilab/neore";

/** Who is behind Neore. The imprint has the full address. */
const MadeBy: FC = () => (
    <Trans>
        Neore is made by Anolilab in Regensburg, Germany. You can{" "}
        <a className="focus-visible:ring-ring rounded-xs underline underline-offset-4 outline-none focus-visible:ring-2" href={REPOSITORY_URL}>
            read its source code
        </a>{" "}
        on GitHub.
    </Trans>
);

export default MadeBy;
