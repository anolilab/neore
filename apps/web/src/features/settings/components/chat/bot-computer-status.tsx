import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { useState } from "react";
import { toast } from "sonner";

import { useCRPC } from "@/lib/lunora/crpc";

export interface BotComputer {
    botId: string;
    lastUsedAt: number;
    state: "paused" | "running" | "starting";
}

interface BotComputerStatusProps {
    bot: { _id: string; computerEnabled: boolean; name: string };
    /** `undefined`: the bot has no computer now (or the list has not been read yet, see `isLoaded`). */
    computer: BotComputer | undefined;
    disabled: boolean;
    isLoaded: boolean;
}

/**
 * A bot's computer in the bot list: whether it runs, sleeps or is not there yet, with a way to pause it at once and to delete it. It wakes by
 * itself when the bot needs it, so there is no button for that.
 */
const BotComputerStatus: FC<BotComputerStatusProps> = ({ bot, computer, disabled, isLoaded }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const [isDeleting, setIsDeleting] = useState(false);
    const pause = useMutation(crpc.bots.computers.pauseBotComputer.mutationOptions());
    const remove = useMutation(crpc.bots.computers.deleteBotComputer.mutationOptions());

    if (computer === undefined) {
        return bot.computerEnabled ? (
            <p className="text-muted-foreground text-xs">{isLoaded ? t`Has a computer. It starts with the bot's first command.` : t`Has a computer`}</p>
        ) : null;
    }

    const lastUsed = formatDateTime(computer.lastUsedAt, i18n.locale, { dateStyle: "medium", timeStyle: "short" });
    const states = {
        paused: t`Computer paused. It wakes when the bot needs it. Last used ${lastUsed}.`,
        running: t`Computer running. Last used ${lastUsed}.`,
        starting: t`Computer starting`,
    } as const;

    return (
        <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span role="status">{states[computer.state]}</span>
            {computer.state === "running" && (
                <Button
                    aria-label={t`Pause the computer of ${bot.name}`}
                    // Asked for, and shown as running until it really sleeps.
                    disabled={disabled || pause.isPending}
                    onClick={() =>
                        pause.mutate(
                            { botId: bot._id as Id<"bots"> },
                            {
                                onError: () => toast.error(t`Could not pause the computer. Please try again.`),
                                onSuccess: (asked) => {
                                    if (asked) {
                                        toast.success(t`The computer is being paused`);
                                    }
                                },
                            },
                        )
                    }
                    size="sm"
                    type="button"
                    variant="ghost"
                >
                    {t`Pause now`}
                </Button>
            )}
            <Button
                aria-label={t`Delete the computer of ${bot.name}`}
                disabled={disabled || remove.isPending}
                onClick={() => setIsDeleting(true)}
                size="sm"
                type="button"
                variant="ghost"
            >
                {t`Delete computer`}
            </Button>
            <ConfirmDialog
                confirmLabel={t`Delete computer`}
                description={t`Every file and program on it is lost, and a command running on it stops. The bot and its chats stay; its next command starts a new, empty computer.`}
                loading={remove.isPending}
                onConfirm={() =>
                    remove.mutate(
                        { botId: bot._id as Id<"bots"> },
                        {
                            onError: () => toast.error(t`Could not delete the computer. Please try again.`),
                            onSuccess: () => setIsDeleting(false),
                        },
                    )
                }
                onOpenChange={setIsDeleting}
                open={isDeleting}
                title={t`Delete the computer of ${bot.name}?`}
            />
        </div>
    );
};

export default BotComputerStatus;
