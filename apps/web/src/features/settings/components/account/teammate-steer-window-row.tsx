"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { DEFAULT_STEER_WINDOW_SECONDS } from "@neore/backend/chat/held-steer";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";

import SettingsRow from "@/components/settings/settings-row";
import { useCRPC } from "@/lib/lunora/crpc";

/** The waits offered; `0` never adds a message without an explicit "Add now". */
const WINDOW_CHOICES = [0, 8, 15, 30, 60];

/** How long a teammate's message into the person's running reply waits for them to stop it. Only where the server takes such messages. */
const TeammateSteerWindowRow: FC<{ onChange: (seconds: number) => void; seconds: number | undefined }> = ({ onChange, seconds }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data: enabled } = useQuery(crpc.chat.teammate_steering.getTeammateSteeringEnabled.queryOptions({}));

    if (enabled !== true) {
        return null;
    }

    const current = seconds ?? DEFAULT_STEER_WINDOW_SECONDS;
    // A value another client saved stays selectable, so the control never shows a wait that is not the stored one.
    const choices = WINDOW_CHOICES.includes(current) ? WINDOW_CHOICES : [...WINDOW_CHOICES, current].toSorted((a, b) => a - b);

    const label = (value: number): string => {
        if (value === 0) {
            return t`Only when I add it`;
        }

        // Inside `t`: a bare `plural()` compiles to the global i18n, which this app never activates.
        // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
        return t`${plural(value, { one: "After # second", other: "After # seconds" })}`;
    };

    return (
        <SettingsRow
            control={
                <Select
                    onValueChange={(value: string | null) => {
                        if (value !== null) {
                            onChange(Number(value));
                        }
                    }}
                    value={String(current)}
                >
                    <SelectTrigger aria-describedby="teammate-steer-window-description" id="teammate-steer-window">
                        <SelectValue>{(value: string | null) => label(Number(value))}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                        {choices.map((value) => (
                            <SelectItem key={value} value={String(value)}>
                                {label(value)}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            }
            description={t`When someone you share a chat with adds a message to your running reply, you see it first and can stop it. It is added only while you are looking at the chat.`}
            descriptionId="teammate-steer-window-description"
            htmlFor="teammate-steer-window"
            title={t`Teammates' messages into your reply`}
        />
    );
};

export default TeammateSteerWindowRow;
