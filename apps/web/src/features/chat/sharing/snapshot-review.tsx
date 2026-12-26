"use client";

import { Field } from "@base-ui/react/field";
import { useLingui } from "@lingui/react/macro";
import type { ArgsOf, ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Label } from "@neore/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { useCallback, useId } from "react";

import { formatToolName } from "./public-thread-message";

type SnapshotDraft = ReturnOf<typeof api.chat.snapshots.previewSnapshot>;
type CreateArguments = ArgsOf<typeof api.chat.snapshots.createSnapshot>;

export type SnapshotAudience = CreateArguments["audience"];
export type SnapshotDays = CreateArguments["days"];

/** The lifetimes a link may have (`vDays` in `backend/lunora/chat/snapshots.ts`); a lifetime the backend drops fails the build here. */
const SNAPSHOT_DAY_CHOICES = [1, 7, 30] as const satisfies ReadonlyArray<SnapshotDays>;

interface SnapshotReviewProperties {
    audience: SnapshotAudience;
    creating: boolean;
    days: SnapshotDays;
    draft: Pick<SnapshotDraft, "canUseOrganization" | "messages" | "title">;
    includeToolDetails: boolean;
    onAudienceChange: (audience: SnapshotAudience) => void;
    onCancel: () => void;
    onCreate: () => void;
    onDaysChange: (days: SnapshotDays) => void;
    onIncludeToolDetailsChange: (include: boolean) => void;
    organizationName?: string;
}

/**
 * What the owner reviews before a snapshot link exists: how many messages, what a reader will see (secrets already hidden, files
 * left out), whether tool details go along, who may open it and when it expires. The text shown is what the server will store, so
 * nothing here is a guess.
 */
const SnapshotReview = ({
    audience,
    creating,
    days,
    draft,
    includeToolDetails,
    onAudienceChange,
    onCancel,
    onCreate,
    onDaysChange,
    onIncludeToolDetailsChange,
    organizationName,
}: SnapshotReviewProperties) => {
    const { t } = useLingui();
    const previewId = useId();
    const toolDetailsId = useId();
    const daysItems = { "1": t`1 day`, "30": t`30 days`, "7": t`7 days` };
    const messageCount = draft.messages.length;
    // The organization was chosen and the chat no longer offers it: the person picks again, nothing is widened for them.
    const isAudienceUnavailable = audience === "organization" && !draft.canUseOrganization;

    const handleAudience = useCallback(
        (value: unknown) => {
            if (value === "anyone" || value === "organization") {
                onAudienceChange(value);
            }
        },
        [onAudienceChange],
    );
    const handleDays = useCallback(
        (value: string | null) => {
            const choice = SNAPSHOT_DAY_CHOICES.find((day) => day === Number(value));

            if (choice !== undefined) {
                onDaysChange(choice);
            }
        },
        [onDaysChange],
    );

    return (
        <section aria-label={t`Review the snapshot`} className="flex flex-col gap-3">
            {draft.title !== undefined && <p className="text-sm font-semibold break-words">{draft.title}</p>}
            <p className="text-sm font-medium">{t`Messages: ${messageCount}`}</p>
            <div className="flex flex-col gap-1">
                <p className="text-muted-foreground text-xs" id={previewId}>
                    {t`What readers will see. Secrets are hidden and files are not included.`}
                </p>
                <ol aria-labelledby={previewId} className="bg-muted/40 flex max-h-80 flex-col gap-2 overflow-y-auto rounded-md border p-2 text-xs">
                    {draft.messages.map((message, index) => (
                        <li className="flex flex-col gap-0.5" key={`${message.role}-${String(index)}`}>
                            <span className="font-medium">{message.speakerName ?? (message.role === "user" ? t`User` : t`Assistant`)}</span>
                            {message.parts.map((part, partIndex) => {
                                switch (part.type) {
                                    case "attachment": {
                                        return (
                                            <span className="text-muted-foreground" key={`p-${String(partIndex)}`}>
                                                {part.mediaType?.startsWith("image/") ? t`Image attachment (hidden)` : t`Attachment (hidden)`}
                                            </span>
                                        );
                                    }
                                    case "source-url": {
                                        return (
                                            <a
                                                className="text-muted-foreground break-all underline"
                                                href={part.url}
                                                key={`p-${String(partIndex)}`}
                                                rel="noopener noreferrer"
                                                target="_blank"
                                            >
                                                {part.title ?? part.url}
                                            </a>
                                        );
                                    }
                                    case "text": {
                                        return (
                                            <span className="break-words whitespace-pre-wrap" key={`p-${String(partIndex)}`}>
                                                {part.text}
                                            </span>
                                        );
                                    }
                                    case "tool": {
                                        const toolName = formatToolName(part.toolName);

                                        return (
                                            <span className="text-muted-foreground flex flex-col gap-1 break-words" key={`p-${String(partIndex)}`}>
                                                {t`Used ${toolName}`}
                                                {(part.input !== undefined || part.output !== undefined) && (
                                                    <details>
                                                        <summary className="cursor-pointer">{t`Tool details`}</summary>
                                                        {part.input !== undefined && <pre className="overflow-x-auto whitespace-pre-wrap">{part.input}</pre>}
                                                        {part.output !== undefined && <pre className="overflow-x-auto whitespace-pre-wrap">{part.output}</pre>}
                                                    </details>
                                                )}
                                            </span>
                                        );
                                    }
                                    default: {
                                        return null;
                                    }
                                }
                            })}
                        </li>
                    ))}
                </ol>
            </div>
            <div className="flex items-start gap-2">
                <Checkbox
                    aria-describedby={`${toolDetailsId}-hint`}
                    checked={includeToolDetails}
                    id={toolDetailsId}
                    onCheckedChange={onIncludeToolDetailsChange}
                />
                <div>
                    <Label htmlFor={toolDetailsId}>{t`Include tool details`}</Label>
                    <p className="text-muted-foreground text-xs" id={`${toolDetailsId}-hint`}>
                        {t`Shows what the tools were asked and what they returned, with secrets hidden.`}
                    </p>
                </div>
            </div>
            <Field.Root className="space-y-2">
                <p className="text-sm font-medium">{t`Who can open it`}</p>
                <RadioGroup aria-label={t`Who can open it`} onValueChange={handleAudience} value={audience}>
                    <Label className="flex items-center gap-2 font-normal">
                        <RadioGroupItem value="anyone" />
                        {t`Anyone with the link`}
                    </Label>
                    <Label className="flex items-center gap-2 font-normal">
                        <RadioGroupItem disabled={!draft.canUseOrganization} value="organization" />
                        {organizationName === undefined ? t`Only people signed in to my organization` : t`Only people signed in to ${organizationName}`}
                    </Label>
                </RadioGroup>
                {!draft.canUseOrganization && <p className="text-muted-foreground text-xs">{t`This chat is not in an organization you belong to.`}</p>}
            </Field.Root>
            <Field.Root className="space-y-2">
                <Label>{t`Link expires in`}</Label>
                <Select items={daysItems} onValueChange={handleDays} value={String(days)}>
                    <SelectTrigger aria-label={t`Link expires in`}>
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="1">{t`1 day`}</SelectItem>
                        <SelectItem value="7">{t`7 days`}</SelectItem>
                        <SelectItem value="30">{t`30 days`}</SelectItem>
                    </SelectContent>
                </Select>
            </Field.Root>
            <div className="flex gap-2">
                <Button className="flex-1" disabled={creating || isAudienceUnavailable} onClick={onCreate}>
                    {t`Create link`}
                </Button>
                <Button disabled={creating} onClick={onCancel} variant="outline">
                    {t`Cancel`}
                </Button>
            </div>
        </section>
    );
};

export default SnapshotReview;
