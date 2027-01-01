import { Trans, useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { ObjectSchema, ValueSchema } from "@neore/backend/workflow/value-schema";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useId } from "react";

import SettingsRow from "@/components/settings/settings-row";
import { useCRPC } from "@/lib/lunora/crpc";

/** The workflow a trigger starts; no `projectId` means it runs an agent. */
export interface TriggerWorkflowState {
    inputs: Record<string, string>;
    projectId: string;
}

export const NO_WORKFLOW: TriggerWorkflowState = { inputs: {}, projectId: "" };

/** Stands in for "an agent" in the picker: a select value cannot be empty. */
const AGENT = "__agent__";
const COMPUTER = "__computer__";
const PAYLOAD_FIELD = "{{payload.title}}";
const PAYLOAD_TEXT = "{{payload}}";

/** The form's choice as the mutations take it; `undefined` for an agent. */
export const workflowFromForm = (workflow: TriggerWorkflowState): { inputs: Record<string, string>; projectId: Id<"projects"> } | undefined =>
    workflow.projectId === "" ? undefined : { inputs: workflow.inputs, projectId: workflow.projectId as Id<"projects"> };

const kindHint = (schema: ValueSchema): string => (schema.type === "string" && schema.enum ? schema.enum.join(" | ") : schema.type);

/** Chooses what the trigger starts, and fills the inputs of a workflow. Shown only where there is a choice: to a person who has a workflow, and for a webhook. */
const TriggerWorkflowFields = ({
    isOnComputer = false,
    onChange,
    onChooseComputer,
    triggerType,
    workflow,
}: {
    /** An agent on the person's computer is chosen. */
    isOnComputer?: boolean;
    onChange: (workflow: TriggerWorkflowState) => void;
    /** Left out where nothing on a computer can be started. */
    onChooseComputer?: () => void;
    /** What the trigger brings decides what an input may name. */
    triggerType: string;
    workflow: TriggerWorkflowState;
}) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const pickerId = useId();
    const { data: newest } = useQuery(crpc.workflow.functions.listStartableWorkflows.queryOptions({}));
    const isOlder = newest !== undefined && workflow.projectId !== "" && newest.workflows.every((candidate) => candidate.id !== workflow.projectId);
    const { data: older } = useQuery(
        crpc.workflow.functions.listStartableWorkflows.queryOptions(isOlder ? { projectId: workflow.projectId as Id<"projects"> } : skipToken),
    );
    const workflows = [...(newest?.workflows ?? []), ...(isOlder ? (older?.workflows ?? []) : [])];

    if (workflows.length === 0 && workflow.projectId === "" && onChooseComputer === undefined) {
        return null;
    }

    const chosen = workflows.find((candidate) => candidate.id === workflow.projectId);
    const isGone = isOlder && older?.workflows.length === 0;
    const inputs = chosen?.inputs as ObjectSchema | undefined;
    const removedInputs = chosen ? Object.keys(workflow.inputs).filter((name) => !Object.hasOwn(inputs?.properties ?? {}, name)) : [];
    const items = [
        { label: t`An agent`, value: AGENT },
        ...(onChooseComputer ? [{ label: t`An agent on my computer`, value: COMPUTER }] : []),
        ...workflows.map((candidate) => {
            return { label: candidate.title, value: candidate.id as string };
        }),
        ...(workflow.projectId !== "" && !chosen ? [{ label: isGone ? t`A workflow that is gone` : t`Loading…`, value: workflow.projectId }] : []),
    ];

    return (
        <>
            <SettingsRow
                control={
                    <Select
                        items={items}
                        onValueChange={(value) => {
                            if (value === COMPUTER) {
                                onChooseComputer?.();

                                return;
                            }

                            onChange({ inputs: {}, projectId: value === AGENT || value === null ? "" : value });
                        }}
                        value={isOnComputer ? COMPUTER : workflow.projectId || AGENT}
                    >
                        <SelectTrigger id={pickerId}>
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {items.map((item) => (
                                <SelectItem key={item.value} value={item.value}>
                                    {item.label}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                }
                description={
                    isOnComputer
                        ? t`A coding agent works on each delivery on your own computer, while you are away too. You look at the result yourself.`
                        : workflows.length > 0 && t`A workflow runs on its own and tells you when it has ended.`
                }
                htmlFor={pickerId}
                title={t`Starts`}
            />
            {inputs && Object.keys(inputs.properties).length > 0 && (
                <fieldset className="border-border/50 space-y-3 py-3 not-first:border-t">
                    <legend className="text-sm font-medium">
                        <Trans>Inputs of the workflow</Trans>
                    </legend>
                    {triggerType === "event" && (
                        <p className="text-muted-foreground text-xs">
                            <Trans>
                                An input can hold what the trigger brings: <code>{PAYLOAD_TEXT}</code> is the text that says what happened.
                            </Trans>
                        </p>
                    )}
                    {triggerType === "webhook" && (
                        <p className="text-muted-foreground text-xs">
                            <Trans>
                                An input can hold what the trigger brings: <code>{PAYLOAD_FIELD}</code> is a field of a webhook&apos;s JSON body.
                            </Trans>
                        </p>
                    )}
                    {Object.entries(inputs.properties).map(([name, schema]) => {
                        const inputId = `${pickerId}-${name}`;

                        return (
                            <div className="space-y-1" key={name}>
                                <Label htmlFor={inputId}>{name}</Label>
                                <Input
                                    aria-describedby={`${inputId}-hint`}
                                    id={inputId}
                                    onChange={(event) => {
                                        onChange({ ...workflow, inputs: { ...workflow.inputs, [name]: event.target.value } });
                                    }}
                                    required={inputs.required?.includes(name)}
                                    value={workflow.inputs[name] ?? ""}
                                />
                                <p className="text-muted-foreground text-xs" id={`${inputId}-hint`}>
                                    {[kindHint(schema), schema.description].filter(Boolean).join(" · ")}
                                </p>
                            </div>
                        );
                    })}
                </fieldset>
            )}
            {removedInputs.map((name) => (
                <p className="text-destructive flex items-center justify-between gap-2 text-xs" key={name}>
                    <Trans>The workflow no longer takes the input “{name}”.</Trans>
                    <Button
                        aria-label={t`Remove ${name}`}
                        onClick={() => {
                            onChange({ ...workflow, inputs: Object.fromEntries(Object.entries(workflow.inputs).filter(([other]) => other !== name)) });
                        }}
                        size="sm"
                        type="button"
                        variant="ghost"
                    >
                        <Trans>Remove</Trans>
                    </Button>
                </p>
            ))}
        </>
    );
};

export default TriggerWorkflowFields;
