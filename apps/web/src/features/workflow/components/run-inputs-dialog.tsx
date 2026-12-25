import { Trans, useLingui } from "@lingui/react/macro";
import type { ObjectSchema, ValueSchema } from "@neore/backend/workflow/value-schema";
import { checkValue } from "@neore/backend/workflow/value-schema";
import { Button } from "@ui/components/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@ui/components/dialog";
import { Input } from "@ui/components/input";
import { Label } from "@ui/components/label";
import { Textarea } from "@ui/components/textarea";
import type { FormEvent } from "react";
import { useId, useState } from "react";

import CompactSelect from "./nodes/compact-select";

const isTextList = (schema: ValueSchema): boolean => schema.type === "array" && schema.items.type === "string";

/** What a field holds, as the value to check: a list of texts may be written one to a line. */
const givenValue = (schema: ValueSchema | undefined, text: string): unknown =>
    schema && isTextList(schema) && !text.trimStart().startsWith("[")
        ? text
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean)
        : text;

/** One input of a run, typed as text and read as its type when the run starts. */
const InputField = ({
    name,
    onChange,
    required,
    schema,
    value,
}: {
    name: string;
    onChange: (value: string) => void;
    required: boolean;
    schema: ValueSchema;
    value: string;
}) => {
    const { t } = useLingui();
    const fieldId = useId();
    const choices = schema.type === "string" ? schema.enum : undefined;
    const options =
        schema.type === "boolean"
            ? [
                  { label: t`Yes`, value: "true" },
                  { label: t`No`, value: "false" },
              ]
            : choices?.map((choice) => {
                  return { label: choice, value: choice };
              });
    const nested = schema.type === "array" || schema.type === "object";
    const shared = {
        "aria-describedby": schema.description ? `${fieldId}-about` : undefined,
        id: fieldId,
        onChange: (event: { target: { value: string } }) => {
            onChange(event.target.value);
        },
        required,
        value,
    };

    const jsonPlaceholder = schema.type === "object" ? "{}" : "[]";
    const field = nested ? (
        <Textarea {...shared} className="font-mono text-sm" placeholder={isTextList(schema) ? t`One per line` : jsonPlaceholder} rows={3} />
    ) : (
        <Input {...shared} step="any" type={schema.type === "number" ? "number" : "text"} />
    );

    return (
        <div className="space-y-1.5">
            <Label htmlFor={fieldId}>
                {name}
                {!required && (
                    <span className="text-muted-foreground font-normal">
                        {" "}
                        <Trans>(optional)</Trans>
                    </span>
                )}
            </Label>
            {options ? (
                <CompactSelect
                    id={fieldId}
                    items={required ? options : [{ label: "—", value: "" }, ...options]}
                    label={name}
                    onSelect={onChange}
                    value={value}
                />
            ) : (
                field
            )}
            {schema.description && (
                <p className="text-muted-foreground text-xs" id={`${fieldId}-about`}>
                    {schema.description}
                </p>
            )}
        </div>
    );
};

const firstValue = (schema: ValueSchema): string => {
    if (schema.type === "boolean") {
        return "false";
    }

    return (schema.type === "string" && schema.enum?.[0]) || "";
};

/** Asks for the inputs a workflow declares, then starts the run with them. */
const RunInputsDialog = ({ onClose, onStart, schema }: { onClose: () => void; onStart: (inputs: Record<string, unknown>) => void; schema: ObjectSchema }) => {
    const { t } = useLingui();
    const fields = Object.entries(schema.properties);
    const isRequired = (name: string): boolean => schema.required?.includes(name) === true;
    const [values, setValues] = useState<Record<string, string>>(() =>
        Object.fromEntries(fields.map(([name, field]) => [name, isRequired(name) ? firstValue(field) : ""])),
    );
    const [problem, setProblem] = useState<string>();

    const handleSubmit = (event: FormEvent) => {
        event.preventDefault();

        const given = Object.fromEntries(
            Object.entries(values)
                .filter(([name, value]) => value !== "" || isRequired(name))
                .map(([name, value]) => [name, givenValue(schema.properties[name], value)]),
        );
        const checked = checkValue(schema, given, { coerce: true, extraFields: "refuse" });

        if (!checked.ok) {
            setProblem(checked.error);

            return;
        }

        onStart(checked.value as Record<string, unknown>);
    };

    return (
        <Dialog
            onOpenChange={(open) => {
                if (!open) {
                    onClose();
                }
            }}
            open
        >
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>
                        <Trans>Run with these inputs</Trans>
                    </DialogTitle>
                </DialogHeader>
                <form className="space-y-4" onSubmit={handleSubmit}>
                    {fields.map(([name, field]) => (
                        <InputField
                            key={name}
                            name={name}
                            onChange={(value) => {
                                setValues((previous) => {
                                    return { ...previous, [name]: value };
                                });
                            }}
                            required={isRequired(name)}
                            schema={field}
                            value={values[name] ?? ""}
                        />
                    ))}
                    {problem !== undefined && (
                        <p className="text-destructive text-sm" role="alert">
                            {problem}
                        </p>
                    )}
                    <DialogFooter>
                        <Button onClick={onClose} type="button" variant="outline">
                            <Trans>Cancel</Trans>
                        </Button>
                        <Button aria-label={t`Start the run`} type="submit">
                            <Trans>Run</Trans>
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
};

export default RunInputsDialog;
