import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";

import type { useUsageChats } from "../hooks/use-device-usage";

/** The computer could not be read: says so, and tries again on a click. */
const ReadError: FC<{ isFetching: boolean; message: string; onRetry: () => Promise<unknown> }> = ({ isFetching, message, onRetry }) => {
    const { t } = useLingui();

    return (
        <div className="flex flex-wrap items-center gap-3" role="alert">
            <p className="text-destructive text-sm">{message}</p>
            <Button
                disabled={isFetching}
                onClick={() => {
                    void onRetry();
                }}
                size="sm"
                variant="outline"
            >
                {t`Try again`}
            </Button>
        </div>
    );
};

/** The figures are there and whose they are is not: said once, above them. */
export const NamesError: FC<{ chats: ReturnType<typeof useUsageChats> }> = ({ chats: { error, isFetching, refetch } }) => {
    const { t } = useLingui();

    return error === null ? null : <ReadError isFetching={isFetching} message={t`The names of the chats could not be loaded.`} onRetry={refetch} />;
};

export default ReadError;
