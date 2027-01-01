import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { ColumnsIcon, ParagraphIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { useDiffViewStore } from "@/features/develop/lib/diff-view-store";

/** How the diff is shown: the same choices as in Develop. Two columns are not offered on a screen too narrow for them. */
const DiffViewToggles: FC = () => {
    const { t } = useLingui();
    const { hideWhitespace, setHideWhitespace, setSideBySide, sideBySide } = useDiffViewStore();

    return (
        <div aria-label={t`Diff view`} className="flex flex-wrap gap-1" role="group">
            <Button
                aria-pressed={sideBySide}
                className="aria-pressed:bg-muted max-sm:hidden"
                onClick={() => setSideBySide(!sideBySide)}
                size="xs"
                type="button"
                variant="ghost"
            >
                <ColumnsIcon aria-hidden="true" className="size-3.5" />
                {t`Side by side, where there is room`}
            </Button>
            <Button
                aria-pressed={hideWhitespace}
                className="aria-pressed:bg-muted any-pointer-coarse:min-h-11"
                onClick={() => setHideWhitespace(!hideWhitespace)}
                size="xs"
                type="button"
                variant="ghost"
            >
                <ParagraphIcon aria-hidden="true" className="size-3.5" />
                {t`Hide whitespace changes`}
            </Button>
        </div>
    );
};

export default DiffViewToggles;
