"use client";

import { useLingui } from "@lingui/react/macro";
import { Field, FieldDescription, FieldLabel } from "@neore/ui/components/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import type { FC } from "react";
import { useId } from "react";

import { useUpdateUserSettings, useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { showError } from "@/lib/toast";

/** What a change on a Git host is called (`develop/lib/use-request-noun.ts`): each host's own word, or one word for all of them. */
const RequestNounSetting: FC = () => {
    const { t } = useLingui();
    const { data: settings } = useUserSettings();
    const update = useUpdateUserSettings();
    const id = useId();
    const items = [
        { label: t`As the host calls it`, value: "host" as const },
        { label: t`Pull request`, value: "pull request" as const },
        { label: t`Merge request`, value: "merge request" as const },
    ];

    return (
        <Field className="px-1">
            <FieldLabel htmlFor={id}>{t`What to call a change under review`}</FieldLabel>
            <Select
                // Off until the settings load: a choice made before would overwrite one the person has not seen.
                disabled={settings === undefined || update.isPending}
                items={items}
                onValueChange={(requestNoun) => {
                    if (requestNoun !== null) {
                        update.mutate({ requestNoun }, { onError: (error) => showError(error instanceof Error ? error : t`Failed to save settings`) });
                    }
                }}
                value={items.find(({ value }) => value === settings?.requestNoun)?.value ?? "host"}
            >
                <SelectTrigger aria-describedby={`${id}-help`} className="w-fit min-w-56" id={id}>
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    {items.map(({ label, value }) => (
                        <SelectItem key={value} value={value}>
                            {label}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
            <FieldDescription id={`${id}-help`}>{t`Neore uses this word in Develop, in your chats and in the prompts it writes for you.`}</FieldDescription>
        </Field>
    );
};

export default RequestNounSetting;
