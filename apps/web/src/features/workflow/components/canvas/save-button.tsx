import { useLingui } from "@lingui/react/macro";
import { FloppyDiskIcon } from "@phosphor-icons/react";
import { Button } from "@ui/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui/components/tooltip";
import type { FC } from "react";

import { useSyncStore } from "../../stores/sync-store";

interface SaveButtonProps {
    isDirty: boolean;
    onSave: () => void;
}

/** Whether the workflow is saved, and what the save is doing when it is not: saving, trying again (and when), or stopped. */
const SaveButton: FC<SaveButtonProps> = ({ isDirty, onSave }) => {
    const { i18n, t } = useLingui();
    const phase = useSyncStore((state) => state.status.phase);
    const retryAt = useSyncStore((state) => state.status.retryAt);
    const stuck = ["failed", "offline", "retrying"].includes(phase);
    const label = (() => {
        if (phase === "saving") {
            return t`Saving…`;
        }

        if (phase === "retrying") {
            return t`Not saved, trying again`;
        }

        if (phase === "offline") {
            return t`Not saved, offline`;
        }

        if (phase === "failed") {
            return t`Not saved`;
        }

        return isDirty ? t`Save` : t`Saved`;
    })();
    const detail = (() => {
        if (phase === "retrying" && retryAt !== null) {
            return t`The workflow could not be saved. Trying again at ${i18n.date(new Date(retryAt), { timeStyle: "medium" })}.`;
        }

        if (phase === "offline") {
            return t`You are offline. Your changes are on this page and are saved when you are back online.`;
        }

        if (phase === "failed") {
            return t`The workflow could not be saved. Your changes are still on this page; Save tries again.`;
        }

        return isDirty ? t`Save changes` : t`All changes saved`;
    })();

    return (
        <>
            <Tooltip>
                <TooltipTrigger
                    render={
                        <Button
                            aria-busy={phase === "saving"}
                            disabled={!isDirty && !stuck}
                            onClick={onSave}
                            size="sm"
                            variant={isDirty || stuck ? "default" : "ghost"}
                        >
                            <FloppyDiskIcon aria-hidden="true" className="mr-1.5 size-4" />
                            {label}
                        </Button>
                    }
                />
                <TooltipContent>
                    <p>{detail}</p>
                </TooltipContent>
            </Tooltip>
            <span className="sr-only" role="status">
                {phase === "saved" ? "" : label}
            </span>
        </>
    );
};

export default SaveButton;
