import { Trans, useLingui } from "@lingui/react/macro";
import { MAX_SCHEMA_FIELDS, parseValueSchema } from "@neore/backend/workflow/value-schema";
import { PlusIcon, XIcon } from "@phosphor-icons/react";
import { Button } from "@ui/components/button";
import { Checkbox } from "@ui/components/checkbox";
import { Input } from "@ui/components/input";
import { Textarea } from "@ui/components/textarea";
import { useState } from "react";

import type { FieldKind, SchemaField } from "../../utils/schema-fields";
import { emptyField, fieldsOfSchema, schemaOfFields } from "../../utils/schema-fields";
import CompactSelect from "./compact-select";

interface SchemaEditorProps {
    onChange: (schema: unknown) => void;
    schema: unknown;
}

const jsonOf = (schema: unknown): string => JSON.stringify(schema ?? { properties: {}, type: "object" }, null, 2);

/** The rows as the type the step stores: a choice's spaces are only for typing. */
const typeOfRows = (fields: ReadonlyArray<SchemaField>): unknown =>
    schemaOfFields(
        fields.map((field) => {
            return { ...field, choices: field.choices.map((choice) => choice.trim()).filter(Boolean) };
        }),
    );

/** A type too nested for rows, as JSON. Kept as typed until it is a type the run accepts. */
const SchemaJson = ({ onChange, schema }: SchemaEditorProps) => {
    const { t } = useLingui();
    const [text, setText] = useState(() => jsonOf(schema));
    const [problem, setProblem] = useState<string>();
    const [known, setKnown] = useState(schema);

    // Changed by something else than this field: an undo, or somebody else at the canvas.
    if (known !== schema) {
        setKnown(schema);
        setText(jsonOf(schema));
        setProblem(undefined);
    }

    const handleChange = (next: string) => {
        setText(next);

        try {
            const parsed = parseValueSchema(JSON.parse(next));

            setProblem(parsed.ok ? undefined : parsed.error);

            if (parsed.ok) {
                setKnown(parsed.value);
                onChange(parsed.value);
            }
        } catch {
            setProblem(t`This is not valid JSON.`);
        }
    };

    return (
        <div className="space-y-1.5">
            <Textarea
                aria-invalid={problem !== undefined}
                aria-label={t`Type as JSON Schema`}
                className="nodrag nowheel font-mono text-xs"
                onChange={(event) => {
                    handleChange(event.target.value);
                }}
                rows={8}
                value={text}
            />
            {problem !== undefined && (
                <p className="text-destructive text-xs" role="alert">
                    {problem}
                </p>
            )}
        </div>
    );
};

const FieldRow = ({ field, onChange, onRemove }: { field: SchemaField; onChange: (field: SchemaField) => void; onRemove: () => void }) => {
    const { t } = useLingui();
    const kinds: { label: string; value: FieldKind }[] = [
        { label: t`Text`, value: "text" },
        { label: t`Number`, value: "number" },
        { label: t`Yes or no`, value: "boolean" },
        { label: t`Choice`, value: "choice" },
        { label: t`List of texts`, value: "list" },
    ];

    return (
        <li className="border-border/50 space-y-1.5 rounded-lg border p-2">
            <div className="flex items-center gap-1.5">
                <Input
                    aria-label={t`Field name`}
                    className="nodrag h-8 text-sm"
                    onChange={(event) => {
                        onChange({ ...field, name: event.target.value.replaceAll(/\s+/g, "_") });
                    }}
                    placeholder={t`name`}
                    value={field.name}
                />
                <CompactSelect
                    items={kinds}
                    label={t`Kind of value`}
                    onSelect={(kind) => {
                        onChange({ ...field, kind });
                    }}
                    value={field.kind}
                />
                <Button aria-label={t`Remove field`} className="nodrag size-8 shrink-0" onClick={onRemove} size="icon" variant="ghost">
                    <XIcon aria-hidden="true" className="size-3.5" />
                </Button>
            </div>
            {field.kind === "choice" && (
                <Input
                    aria-label={t`Choices, separated by commas`}
                    className="nodrag h-8 text-sm"
                    onChange={(event) => {
                        onChange({ ...field, choices: event.target.value.split(",") });
                    }}
                    placeholder={t`Choices, separated by commas`}
                    value={field.choices.join(",")}
                />
            )}
            <Input
                aria-label={t`What the field is (optional)`}
                className="nodrag h-8 text-sm"
                onChange={(event) => {
                    onChange({ ...field, description: event.target.value });
                }}
                placeholder={t`What the field is (optional)`}
                value={field.description}
            />
            {/* eslint-disable-next-line jsx-a11y/label-has-associated-control -- the checkbox is inside */}
            <label className="nodrag flex items-center gap-2 text-xs">
                <Checkbox
                    checked={field.required}
                    onCheckedChange={(required) => {
                        onChange({ ...field, required });
                    }}
                />
                <Trans>Required</Trans>
            </label>
        </li>
    );
};

/** Edits a declared type: a row per field, or JSON for one that nests deeper. */
const SchemaEditor = ({ onChange, schema }: SchemaEditorProps) => {
    const { t } = useLingui();
    // The rows as typed: a field with no name yet is a row, but not part of the type.
    const [fields, setFields] = useState(() => fieldsOfSchema(schema));
    const [known, setKnown] = useState(schema);

    if (fields === undefined) {
        return <SchemaJson onChange={onChange} schema={schema} />;
    }

    // Changed by something else than these rows: an undo, or somebody else at the canvas.
    if (known !== schema) {
        setKnown(schema);

        if (jsonOf(schema) !== jsonOf(typeOfRows(fields))) {
            setFields(fieldsOfSchema(schema));
        }
    }

    const names = fields.map((field) => field.name).filter((name) => name !== "");
    const parsed = parseValueSchema(typeOfRows(fields));
    const typeProblem = parsed.ok ? undefined : parsed.error;
    const problem = new Set(names).size === names.length ? typeProblem : t`Two fields have the same name.`;

    const update = (next: SchemaField[]) => {
        setFields(next);
        onChange(typeOfRows(next));
    };

    return (
        <div className="space-y-1.5">
            <ul className="space-y-1.5">
                {fields.map((field, index) => (
                    <FieldRow
                        field={field}
                        // eslint-disable-next-line react-x/no-array-index-key -- rows have no other identity: a name can be empty or repeated while typing
                        key={index}
                        onChange={(next) => {
                            update(fields.map((other, at) => (at === index ? next : other)));
                        }}
                        onRemove={() => {
                            update(fields.filter((_, at) => at !== index));
                        }}
                    />
                ))}
            </ul>
            {problem !== undefined && (
                <p className="text-destructive text-xs" role="alert">
                    {problem}
                </p>
            )}
            <Button
                className="nodrag h-8 w-full text-xs"
                disabled={fields.length >= MAX_SCHEMA_FIELDS}
                onClick={() => {
                    update([...fields, emptyField()]);
                }}
                size="sm"
                variant="outline"
            >
                <PlusIcon aria-hidden="true" className="size-3.5" />
                <Trans>Add field</Trans>
            </Button>
        </div>
    );
};

export default SchemaEditor;
