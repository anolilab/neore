import { Trans } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { ColumnsIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { useDiffViewStore } from "@/features/develop/lib/diff-view-store";

/** The choice between one column and two, the same as in Develop. Not on a screen too narrow for two. */
const SideBySideToggle: FC = () => {
    const { setSideBySide, sideBySide } = useDiffViewStore();

    return (
        <Button
            aria-pressed={sideBySide}
            className="aria-pressed:bg-muted self-start max-sm:hidden"
            onClick={() => setSideBySide(!sideBySide)}
            size="xs"
            type="button"
            variant="ghost"
        >
            <ColumnsIcon aria-hidden="true" className="size-3.5" />
            <Trans>Side by side, where there is room</Trans>
        </Button>
    );
};

export default SideBySideToggle;
