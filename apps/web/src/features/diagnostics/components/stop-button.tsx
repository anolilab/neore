import { useLingui } from "@lingui/react/macro";
import { UsageUnansweredError } from "@neore/client-runtime/device-usage";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { use, useState } from "react";
import { toast } from "sonner";

import { UsageComputerContext } from "../hooks/use-usage-computers";

interface StopButtonProps {
    /** What ends and what stays, for the question. */
    description: string;
    /** Says what it stops, for whoever hears the button alone. */
    label: string;
    /** Without one, what all ended sessions left. */
    sessionId?: string;
    text: string;
    title: string;
}

/** Stops a chat's agent or leftovers after a question. What does not end by itself within five seconds is forced only after another one. */
const StopButton: FC<StopButtonProps> = ({ description, label, sessionId, text, title }) => {
    const { t } = useLingui();
    const queryClient = useQueryClient();
    const { key, name, reader } = use(UsageComputerContext);
    const [asks, setAsks] = useState<"force" | "stop">();
    const stop = useMutation({
        mutationFn: reader.stop,
        // Never held for a later connection.
        networkMode: "always",
        onError: (error) => {
            setAsks(undefined);
            // It may have been stopped all the same: the list says so with the next look.
            toast.error(
                error instanceof UsageUnansweredError && error.failure === "unreachable"
                    ? t`“${name}” did not answer in time. Look at the list before you try again.`
                    : t`That could not be stopped.`,
            );
        },
        onSuccess: (outcome) => {
            setAsks(outcome === "running" ? "force" : undefined);

            if (outcome === "gone") {
                toast.info(t`It had already ended.`);
            } else if (outcome === "refused") {
                toast.error(t`This computer does not let Neore stop that program.`);
            }

            return queryClient.invalidateQueries({ queryKey: ["device-usage", key, "now"] });
        },
    });
    const isForce = asks === "force";

    return (
        <>
            <Button aria-label={label} onClick={() => setAsks("stop")} size="sm" variant="outline">
                {text}
            </Button>
            <ConfirmDialog
                confirmLabel={isForce ? t`Force stop` : t`Stop`}
                description={isForce ? t`It did not end when it was asked to. A forced stop loses what it has not saved.` : description}
                destructive
                loading={stop.isPending}
                onConfirm={() => stop.mutate({ force: isForce, ...(sessionId !== undefined && { sessionId }) })}
                onOpenChange={(isOpen) => {
                    // While it is on its way the answer may be another question.
                    if (!isOpen && !stop.isPending) {
                        setAsks(undefined);
                    }
                }}
                open={asks !== undefined}
                title={isForce ? t`Still running. Force stop?` : title}
            />
        </>
    );
};

export default StopButton;
