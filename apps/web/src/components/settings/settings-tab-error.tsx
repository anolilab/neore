import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { ArrowsClockwiseIcon, WarningIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { ErrorUtilities } from "@/lib/errors";

const CHUNK_LOAD_MESSAGE = /dynamically imported module|importing a module script failed|loading chunk|loading css chunk/i;

const isChunkLoadError = (error: Error): boolean => error.name === "ChunkLoadError" || CHUNK_LOAD_MESSAGE.test(error.message);

const SettingsTabError: FC<{ error: Error; onRetry: () => void }> = ({ error, onRetry }) => {
    const { i18n, t } = useLingui();
    const userMessage = ErrorUtilities.getUserMessage(error, i18n);
    // A chunk that failed to load is requested at the same address again by a retry: only a reload gets a fresh page.
    const chunkFailed = isChunkLoadError(error);

    return (
        <div className="flex h-64 flex-col items-center justify-center gap-4 p-6 text-center">
            <WarningIcon className="text-destructive h-8 w-8" />
            <div role="alert">
                <p className="font-medium">{t`Something went wrong`}</p>
                <p className="text-muted-foreground mt-1 text-sm">{userMessage}</p>
            </div>
            <Button onClick={onRetry} size="sm" variant="outline">
                <ArrowsClockwiseIcon className="mr-2 h-4 w-4" />
                {t`Try again`}
            </Button>
            {chunkFailed ? (
                <Button
                    onClick={() => {
                        globalThis.location.reload();
                    }}
                    size="sm"
                    variant="outline"
                >
                    {t`Reload the page`}
                </Button>
            ) : null}
        </div>
    );
};

export default SettingsTabError;
