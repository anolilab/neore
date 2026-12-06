import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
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

type DeliverToSelectProps = {
    /** Called after a save the server accepted, for a parent that holds a snapshot of the row (the task form). */
    onSaved?: (connectionId: Id<"messengerConnections"> | null) => void;
    value: Id<"messengerConnections"> | null;
} & ({ kind: "task"; taskId: Id<"tasks"> } | { kind: "trigger"; triggerId: Id<"triggers"> });

/**
 * Picks which of the person's own paired chats is told, in a short generic note and a link, when this routine or task
 * finishes a run with a result. Saved on change. What was chosen is shown while the server confirms it, and only for as long
 * as `value` has not moved since: once the row catches up, or another tab changes it, `value` is shown again; a failed save
 * puts the old choice back. Lists only connections the server would send to (`deliverable`), plus the one already chosen so
 * it can be switched off. A failed read of the connections is shown with a retry, not as "none". The control is off while a
 * save is out, so saves reach the server one at a time and the last choice is the one it keeps.
 */
const DeliverToSelect: FC<DeliverToSelectProps> = ({ onSaved, value, ...target }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const selectId = useId();
    const { data, isError, refetch } = useMessengerConnections();
    const setTrigger = useMutation(crpc.triggers.delivery.setTriggerDelivery.mutationOptions());
    const setTask = useMutation(crpc.tasks.delivery.setTaskDelivery.mutationOptions());
    const [saving, setSaving] = useState(false);
    const [chosen, setChosen] = useState<{ connectionId: Id<"messengerConnections"> | null; from: Id<"messengerConnections"> | null } | null>(null);

    // The row moved on from what the save started from (it caught up, or another tab changed it): what was chosen is spent.
    if (chosen !== null && chosen.from !== value) {
        setChosen(null);
    }

    const current = chosen !== null && chosen.from === value ? chosen.connectionId : value;
    const choices = (data ?? []).filter((connection) => connection.deliverable || connection._id === current);

    if (data === undefined && isError) {
        return (
            <SettingsRow
                control={
                    <Button onClick={() => refetch()} size="sm" variant="outline">
                        {t`Retry`}
                    </Button>
                }
                description={t`Could not load your messenger connections. Try again.`}
                title={t`Deliver to my messenger`}
            />
        );
    }

    if (choices.length === 0) {
        return null;
    }

    const label = (connection: (typeof choices)[number]): string => {
        const platform = PLATFORM_NAMES[connection.platform] ?? connection.platform;
        const who = connection.platformUsername ?? connection.displayName;

        return who ? `${platform} (${who})` : platform;
    };

    const save = (selected: string | null) => {
        if (saving) {
            return;
        }

        const connectionId = selected === null || selected === NONE ? null : (selected as Id<"messengerConnections">);
        const options = {
            onError: () => {
                setChosen(null);
                toast.error(t`Failed to update where results are sent`);
            },
            onSettled: () => setSaving(false),
            onSuccess: () => onSaved?.(connectionId),
        };

        setChosen({ connectionId, from: value });
        setSaving(true);

        if (target.kind === "trigger") {
            setTrigger.mutate({ connectionId, triggerId: target.triggerId }, options);
        } else {
            setTask.mutate({ connectionId, taskId: target.taskId }, options);
        }
    };

    return (
        <SettingsRow
            control={
                <div className="flex items-center gap-2">
                    {saving ? (
                        <span className="text-muted-foreground text-xs" role="status">
                            {t`Saving…`}
                        </span>
                    ) : null}
                    <Select
                        disabled={saving}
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
                </div>
            }
            description={t`Sends a short note and a link to your own chat when a run finishes with a result. The result itself never leaves the app.`}
            htmlFor={selectId}
            title={t`Deliver to my messenger`}
        />
    );
};

export default DeliverToSelect;
