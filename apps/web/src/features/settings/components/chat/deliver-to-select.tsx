import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { useId, useState } from "react";
import { toast } from "sonner";

import SettingsRow from "@/components/settings/settings-row";
import { useMessengerConnections } from "@/features/settings/connectors/messenger/hooks/use-messenger-connections";
import { useCRPC } from "@/lib/lunora/crpc";

const NONE = "__none__";

const PLATFORM_NAMES: Record<string, string> = { slack: "Slack", telegram: "Telegram" };

type DeliverToSelectProps =
    | { kind: "task"; taskId: Id<"tasks">; value: Id<"messengerConnections"> | null }
    | { kind: "trigger"; triggerId: Id<"triggers">; value: Id<"messengerConnections"> | null };

/**
 * Picks which of the person's own paired chats is told, in a short generic note and a link, when this routine or task
 * finishes a run with a result. Saved on change, and shows what was saved: a failed save leaves the choice as it was, and a
 * successful one is shown even where the parent still holds the row it opened with (the task form). Lists only connections
 * the server would send to (`deliverable`), plus the one already chosen so it can be switched off.
 */
const DeliverToSelect: FC<DeliverToSelectProps> = ({ value, ...target }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const selectId = useId();
    const { data: connections = [] } = useMessengerConnections();
    const setTrigger = useMutation(crpc.triggers.delivery.setTriggerDelivery.mutationOptions());
    const setTask = useMutation(crpc.tasks.delivery.setTaskDelivery.mutationOptions());
    const [saved, setSaved] = useState<{ connectionId: Id<"messengerConnections"> | null } | null>(null);
    const current = saved === null ? value : saved.connectionId;

    const choices = connections.filter((connection) => connection.deliverable || connection._id === current);

    if (choices.length === 0) {
        return null;
    }

    const label = (connection: (typeof choices)[number]): string => {
        const platform = PLATFORM_NAMES[connection.platform] ?? connection.platform;
        const who = connection.platformUsername ?? connection.displayName;

        return who ? `${platform} (${who})` : platform;
    };

    const save = (selected: string | null) => {
        const connectionId = selected === null || selected === NONE ? null : (selected as Id<"messengerConnections">);
        const options = {
            onError: () => toast.error(t`Failed to update where results are sent`),
            onSuccess: () => setSaved({ connectionId }),
        };

        if (target.kind === "trigger") {
            setTrigger.mutate({ connectionId, triggerId: target.triggerId }, options);
        } else {
            setTask.mutate({ connectionId, taskId: target.taskId }, options);
        }
    };

    return (
        <SettingsRow
            control={
                <Select
                    items={[
                        { label: t`Not sent`, value: NONE },
                        ...choices.map((connection) => {
                            return { label: label(connection), value: connection._id };
                        }),
                    ]}
                    onValueChange={save}
                    value={current ?? NONE}
                >
                    <SelectTrigger id={selectId}>
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value={NONE}>{t`Not sent`}</SelectItem>
                        {choices.map((connection) => (
                            <SelectItem key={connection._id} value={connection._id}>
                                {label(connection)}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            }
            description={t`Sends a short note and a link to your own chat when a run finishes with a result. The result itself never leaves the app.`}
            htmlFor={selectId}
            title={t`Deliver to my messenger`}
        />
    );
};

export default DeliverToSelect;
