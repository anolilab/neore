"use client";

/**
 * A coding agent's form question as a card in the thread (`getHostQuestions`): the agent's words as plain text (never Markdown or a link), one
 * control per field, "Send answer" and "Decline". The look is the ask-user card's. The draft is the card's own state, so it survives the live
 * query running again; a failed send keeps it. The rules an answer must meet are the backend's (`@neore/backend/acp/question-answers`), so an
 * inline error is the refusal the server would give.
 */

import { useLingui } from "@lingui/react/macro";
import type { AnswerProblemCode, HostAnswer, HostQuestionField } from "@neore/backend/acp/question-answers";
import type { FieldDraft, QuestionDraft } from "@neore/backend/acp/question-draft";
import { answersOfDraft, draftProblems, initialDraft } from "@neore/backend/acp/question-draft";
import { QUESTION_TEXT_ANSWER_MAX } from "@neore/backend/acp/question-limits";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Textarea } from "@neore/ui/components/textarea";
import { ChatCircleDotsIcon, CircleNotchIcon } from "@phosphor-icons/react";
import type { FC, FormEvent } from "react";
import { useId, useRef, useState } from "react";

import { RequestButton, RequestChoiceInput, RequestChoiceNumber } from "@/features/chat/requests/request-control";

import { toggleAskUserChoice } from "../thread/ask-user-choices";
import HostQuestionCountdown from "./host-question-countdown";

export interface HostQuestionView {
    fields: ReadonlyArray<HostQuestionField>;
    message: string;
    requestId: string;
}

/** What a card says about its own send: nothing yet, on its way, or taken by the backend and waiting on the computer. */
export type HostQuestionSend = "idle" | "sending" | "sent";

const PLAIN_TEXT_LONG = 120;

/**
 * The most UTF-16 units a text box takes. The cap is in `.length` units, as the backend counts it; an agent's own `max` counts code points
 * (an emoji is 2 units), so twice it is the most that can still fit, and the rules say the rest.
 */
const maxLengthOf = (field: HostQuestionField): number =>
    Math.min(field.max === undefined ? QUESTION_TEXT_ANSWER_MAX : field.max * 2, QUESTION_TEXT_ANSWER_MAX);

/** The kinds that are a group of radios or checkboxes under a legend, not one control under a label. */
const GROUP_KINDS: ReadonlySet<HostQuestionField["kind"]> = new Set(["boolean", "choice", "multi_choice"]);

const useProblemText = () => {
    const { t } = useLingui();

    return (code: AnswerProblemCode, field: HostQuestionField): string => {
        switch (code) {
            case "not_a_number": {
                return t`Enter a number.`;
            }
            case "not_a_whole_number": {
                return t`Enter a whole number.`;
            }
            case "out_of_range": {
                return t`That number is out of range.`;
            }
            case "pick_one": {
                return t`Pick one option.`;
            }
            case "required": {
                return t`This answer is required.`;
            }
            case "too_long": {
                return t`This answer is too long.`;
            }
            case "wrong_format": {
                if (field.format === "email") {
                    return t`Enter an email address.`;
                }

                if (field.format === "uri") {
                    return t`Enter a web address, such as https://example.com.`;
                }

                return field.format === "date" ? t`Enter a date.` : t`Enter a date and time.`;
            }
            case "wrong_length": {
                return t`This answer is too short or too long.`;
            }
            case "wrong_picks": {
                return t`Pick a different number of options.`;
            }
            default: {
                return t`Check this answer.`;
            }
        }
    };
};

const controlIdOf = (prefix: string, field: HostQuestionField): string => `${prefix}-${field.id}-control`;

/**
 * Fields whose native box (a date, a date and time) holds something half typed: the box then reads `""` and sets `validity.badInput`, which is
 * an answer that does not fit, not an unanswered question.
 */
const incompleteFieldIds = (form: HTMLFormElement | null, idPrefix: string, fields: ReadonlyArray<HostQuestionField>): string[] =>
    fields
        .filter((field) => form?.querySelector<HTMLInputElement>(`[id="${CSS.escape(controlIdOf(idPrefix, field))}"]`)?.validity.badInput === true)
        .map((field) => field.id);

interface FieldProps {
    disabled: boolean;
    draft: FieldDraft;
    error: string | undefined;
    field: HostQuestionField;
    /** The number of the field's first choice on the card, as its key hint (`use-request-keys.ts`). */
    firstNumber: number;
    idPrefix: string;
    onChange: (patch: Partial<FieldDraft>) => void;
}

const inputTypeOf = (format: HostQuestionField["format"]): "date" | "datetime-local" | "email" | "text" | "url" => {
    switch (format) {
        case "date": {
            return "date";
        }
        case "date-time": {
            return "datetime-local";
        }
        case "email": {
            return "email";
        }
        case "uri": {
            return "url";
        }
        default: {
            return "text";
        }
    }
};

/** After a label: a star for the eye, words for a screen reader. */
const RequiredMark: FC<{ required: boolean }> = ({ required }) => {
    const { t } = useLingui();

    return required ? (
        <>
            <span aria-hidden="true" className="text-destructive ms-0.5">
                *
            </span>
            <span className="sr-only"> {t`(required)`}</span>
        </>
    ) : null;
};

const TextualField: FC<FieldProps & { describedBy: string | undefined; labelId: string }> = ({
    describedBy,
    disabled,
    labelId,
    draft,
    error,
    field,
    idPrefix,
    onChange,
}) => {
    const id = controlIdOf(idPrefix, field);
    const common = {
        "aria-describedby": describedBy,
        "aria-invalid": error === undefined ? undefined : true,
        "aria-labelledby": labelId,
        "aria-required": field.required || undefined,
        disabled,
        id,
        size: "sm" as const,
        value: draft.text,
    };

    if (field.kind === "text" && field.format === undefined && (field.max === undefined || field.max > PLAIN_TEXT_LONG)) {
        return <Textarea {...common} maxLength={maxLengthOf(field)} onChange={(event) => onChange({ text: event.target.value })} rows={3} />;
    }

    const isNumeric = field.kind === "number" || field.kind === "integer";
    const numericMode = field.kind === "integer" ? "numeric" : "decimal";

    return (
        <Input
            {...common}
            autoComplete="off"
            inputMode={isNumeric ? numericMode : undefined}
            maxLength={field.kind === "text" && field.format === undefined ? maxLengthOf(field) : undefined}
            onChange={(event) => onChange({ text: event.target.value })}
            // A date and time with seconds (a default that has them) shows and keeps them.
            step={field.format === "date-time" && draft.text.length > "YYYY-MM-DDTHH:mm".length ? 1 : undefined}
            type={isNumeric ? "text" : inputTypeOf(field.format)}
        />
    );
};

/** How many choices the fields before `index` show, so the choices are numbered through the whole card. */
const choicesBefore = (fields: ReadonlyArray<HostQuestionField>, index: number): number => {
    let count = 0;

    for (const field of fields.slice(0, index)) {
        if (field.kind === "boolean") {
            count += 2;
        } else if (field.kind === "choice" || field.kind === "multi_choice") {
            count += field.choices?.length ?? 0;
        }
    }

    return count;
};

/** Radios or checkboxes of one field. A radio picked again is cleared, as the ask-user card's are. */
const ChoiceField: FC<
    Omit<FieldProps, "draft"> & { describedBy: string | undefined; labels: ReadonlyArray<string>; multi: boolean; picked: ReadonlyArray<number> }
> = ({ describedBy, disabled, error, field, firstNumber, idPrefix, labels, multi, onChange, picked }) => (
    // A group of radios is one control and says itself that it is wrong; a plain group cannot (`aria-invalid` is not its attribute), so each checkbox
    // does. The legend says "required" and the error is the description.
    <fieldset
        aria-describedby={describedBy}
        aria-invalid={!multi && error !== undefined ? true : undefined}
        className="flex flex-col gap-2"
        role={multi ? undefined : "radiogroup"}
    >
        <legend className="mb-1 text-sm font-medium whitespace-pre-wrap">
            {field.label}
            <RequiredMark required={field.required} />
        </legend>
        {labels.map((label, index) => {
            const id = index === 0 ? controlIdOf(idPrefix, field) : `${idPrefix}-${field.id}-${String(index)}`;
            const toggle = (): void => {
                // The picks are indexes; `toggleAskUserChoice` works on the labels, which are distinct, so it maps through them.
                const next = toggleAskUserChoice(
                    picked.map((pick) => labels[pick] ?? ""),
                    label,
                    multi,
                );

                onChange({ picks: next.map((entry) => labels.indexOf(entry)).toSorted((a, b) => a - b) });
            };

            return (
                // The number sits outside the label, whose text is the choice alone.
                <div className="flex items-center gap-2" key={label}>
                    <RequestChoiceNumber number={firstNumber + index} />
                    <label className="flex items-center gap-2 text-sm" htmlFor={id}>
                        <RequestChoiceInput
                            aria-describedby={multi && error !== undefined ? describedBy : undefined}
                            aria-invalid={multi && error !== undefined ? true : undefined}
                            checked={picked.includes(index)}
                            disabled={disabled}
                            id={id}
                            name={`${idPrefix}-${field.id}`}
                            number={firstNumber + index}
                            onChange={toggle}
                            onClick={() => {
                                if (!multi && picked.includes(index)) {
                                    onChange({ picks: [] });
                                }
                            }}
                            type={multi ? "checkbox" : "radio"}
                        />
                        <span className="whitespace-pre-wrap">{label}</span>
                    </label>
                </div>
            );
        })}
    </fieldset>
);

const FormField: FC<FieldProps> = (props) => {
    const { t } = useLingui();
    const { draft, error, field, idPrefix, onChange } = props;
    const descriptionId = field.description === undefined ? undefined : `${idPrefix}-${field.id}-description`;
    const labelId = `${idPrefix}-${field.id}-label`;
    const errorId = error === undefined ? undefined : `${idPrefix}-${field.id}-error`;
    const describedBy = [descriptionId, errorId].filter(Boolean).join(" ") || undefined;
    let control;

    if (field.kind === "choice" || field.kind === "multi_choice") {
        control = <ChoiceField {...props} describedBy={describedBy} labels={field.choices ?? []} multi={field.kind === "multi_choice"} picked={draft.picks} />;
    } else if (field.kind === "boolean") {
        control = (
            <ChoiceField
                {...props}
                describedBy={describedBy}
                labels={[t`Yes`, t`No`]}
                multi={false}
                onChange={(patch) => {
                    const [pick] = patch.picks ?? [];

                    onChange({ bool: pick === undefined ? undefined : pick === 0 });
                }}
                picked={draft.bool === undefined ? [] : [draft.bool ? 0 : 1]}
            />
        );
    } else {
        control = <TextualField {...props} describedBy={describedBy} labelId={labelId} />;
    }

    const isGroup = GROUP_KINDS.has(field.kind);

    return (
        <div className="flex flex-col gap-1">
            {isGroup ? (
                control
            ) : (
                <>
                    <label className="text-sm font-medium whitespace-pre-wrap" htmlFor={controlIdOf(idPrefix, field)} id={labelId}>
                        {field.label}
                        <RequiredMark required={field.required} />
                    </label>
                    {control}
                </>
            )}
            {field.description !== undefined && (
                <p className="text-muted-foreground text-xs whitespace-pre-wrap" id={descriptionId}>
                    {field.description}
                </p>
            )}
            {error !== undefined && (
                <p className="text-destructive text-xs" id={errorId} role="alert">
                    {error}
                </p>
            )}
        </div>
    );
};

interface HostQuestionCardProps {
    /** The agent's name, as the thread shows it. */
    agent: string;
    /** A failed send's reason, shown under the form; what was typed stays. */
    failure?: string;
    onAnswer: (answers: HostAnswer[]) => void;
    onDecline: () => void;
    question: HostQuestionView;
    send: HostQuestionSend;
    /** When the computer stops waiting, on this device's clock. */
    until: number;
}

/** One waiting question. Keyed by its request id by the caller, so its draft outlives every re-run of the query. */
const HostQuestionCard: FC<HostQuestionCardProps> = ({ agent, failure, onAnswer, onDecline, question, send, until }) => {
    const { i18n, t } = useLingui();
    const problemText = useProblemText();
    const idPrefix = useId();
    const headingId = `${idPrefix}-heading`;
    const [draft, setDraft] = useState<QuestionDraft>(() => initialDraft(question.fields, i18n.locale));
    const [problems, setProblems] = useState<Record<string, AnswerProblemCode>>({});
    const form = useRef<HTMLFormElement>(null);
    const locked = send !== "idle";

    const change = (field: HostQuestionField, patch: Partial<FieldDraft>): void => {
        setDraft((current) => {
            return { ...current, [field.id]: { ...(current[field.id] ?? { picks: [], text: "" }), ...patch } };
        });
        // An error clears when its field is edited: the next submit judges it again.
        setProblems((current) => (Object.hasOwn(current, field.id) ? Object.fromEntries(Object.entries(current).filter(([id]) => id !== field.id)) : current));
    };

    const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
        event.preventDefault();

        if (locked) {
            return;
        }

        const found = draftProblems(question.fields, draft, i18n.locale);

        for (const id of incompleteFieldIds(form.current, idPrefix, question.fields)) {
            found[id] = "wrong_format";
        }

        setProblems(found);

        const first = question.fields.find((field) => Object.hasOwn(found, field.id));

        if (first) {
            // The first control of the first field that is wrong takes focus, as the browser's own validation would.
            form.current?.querySelector<HTMLElement>(`[id="${CSS.escape(controlIdOf(idPrefix, first))}"]`)?.focus();

            return;
        }

        onAnswer(answersOfDraft(question.fields, draft, i18n.locale));
    };

    let status = t`Waiting for your answer`;

    if (send === "sending") {
        status = t`Sending your answer…`;
    } else if (send === "sent") {
        status = t`Answer sent — continuing`;
    }

    return (
        <li>
            <div aria-labelledby={headingId} className="surface-flat rounded-xl p-3" data-request-card="" role="group">
                <div className="flex items-start gap-2">
                    <ChatCircleDotsIcon aria-hidden="true" className="text-primary-text mt-0.5 size-4 shrink-0" />
                    <div className="min-w-0 flex-1">
                        <p className="text-muted-foreground text-xs" id={headingId}>
                            {t`${agent} has a question`}
                        </p>
                        <p className="text-sm font-medium whitespace-pre-wrap">{question.message}</p>
                        <p aria-live="polite" className="text-muted-foreground mt-1 text-xs" role="status">
                            {status}
                        </p>
                        <HostQuestionCountdown until={until} />
                    </div>
                </div>
                <form className="mt-3 flex flex-col gap-3" noValidate onSubmit={onSubmit} ref={form}>
                    {question.fields.map((field, index) => {
                        const code = problems[field.id];

                        return (
                            <FormField
                                disabled={locked}
                                draft={draft[field.id] ?? { picks: [], text: "" }}
                                error={code === undefined ? undefined : problemText(code, field)}
                                field={field}
                                firstNumber={1 + choicesBefore(question.fields, index)}
                                idPrefix={idPrefix}
                                key={field.id}
                                onChange={(patch) => change(field, patch)}
                            />
                        );
                    })}
                    <p className="text-muted-foreground text-xs">{t`Do not type passwords or keys here. Set them on your computer instead.`}</p>
                    {failure !== undefined && (
                        <p className="text-destructive text-xs" role="alert">
                            {failure}
                        </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                        <RequestButton answer="primary" disabled={locked} size="sm" type="submit">
                            {send === "sending" && <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />}
                            {t`Send answer`}
                        </RequestButton>
                        <Button disabled={locked} onClick={onDecline} size="sm" type="button" variant="ghost">
                            {t`Decline`}
                        </Button>
                    </div>
                </form>
            </div>
        </li>
    );
};

export default HostQuestionCard;
