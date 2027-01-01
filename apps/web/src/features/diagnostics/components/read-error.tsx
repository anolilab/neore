import { useLingui } from "@lingui/react/macro";
import { UsageUnansweredError } from "@neore/client-runtime/device-usage";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";
import { use } from "react";

import type { useUsageChats } from "../hooks/use-device-usage";
import { UsageComputerContext } from "../hooks/use-usage-computers";

/** The computer could not be read: says so, and why where the person can do something about it, and tries again on a click. */
const ReadError: FC<{ error: Error | null; isFetching: boolean; message: string; onRetry: () => Promise<unknown> }> = ({
    error,
    isFetching,
    message,
    onRetry,
}) => {
    const { t } = useLingui();
    const { name } = use(UsageComputerContext);
    const failure = error instanceof UsageUnansweredError ? error.failure : undefined;
    let text = message;

    if (failure === "outdated") {
        text = t`Update Neore on “${name}” to see what its chats use.`;
    } else if (failure === "unreachable") {
        text = t`“${name}” does not answer. It must be on, with Neore open.`;
    }

    return (
        <div className="flex flex-wrap items-center gap-3" role="alert">
            <p className="text-destructive text-sm">{text}</p>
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

    return error === null ? null : (
        <ReadError error={error} isFetching={isFetching} message={t`The names of the chats could not be loaded.`} onRetry={refetch} />
    );
};

export default ReadError;
