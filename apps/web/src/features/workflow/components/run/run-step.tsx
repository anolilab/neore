import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { StepQuestion } from "@neore/backend/workflow/wait-shape";
import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { Button } from "@ui/components/button";
import { Textarea } from "@ui/components/textarea";
import { useId, useState } from "react";

import { formatDuration, statusViewOf } from "../../utils/run-status";
import QuestionCard from "./question-card";
import ValueView, { textOfValue } from "./value-view";

export interface RunStepRow {
    completedAt?: number;
    error?: string;
    nodeId: string;
    nodeType: string;
    output?: unknown;
    /** The result was left out of the list for its size, and is read on its own. */
    outputOmitted?: boolean;
    prompt?: string;
    question?: StepQuestion;
    startedAt?: number;
    status: string;
    threadId?: string;
    usage?: { totalTokens: number };
}

/** An edited result as it is handed on: JSON stays what it was, and text that was JSON must still be JSON. */
const editedValue = (original: unknown, text: string): { ok: false } | { ok: true; value: unknown } => {
    if (typeof original === "string") {
        return { ok: true, value: text };
    }

    try {
        return { ok: true, value: JSON.parse(text) };
    } catch {
        return { ok: false };
    }
};

const ResultEditor = ({ isBusy, onCancel, onSave, output }: { isBusy: boolean; onCancel: () => void; onSave: (output: unknown) => void; output: unknown }) => {
    const { t } = useLingui();
    const [text, setText] = useState(() => textOfValue(output));
    const [isInvalid, setIsInvalid] = useState(false);

    return (
        <div className="space-y-2">
            <Textarea
                aria-invalid={isInvalid}
                aria-label={t`Your version of the result`}
                className="font-mono text-xs"
                onChange={(event) => {
                    setText(event.target.value);
                    setIsInvalid(false);
                }}
                rows={8}
                value={text}
            />
            {isInvalid && (
                <p className="text-destructive text-xs" role="alert">
                    <Trans>This is not valid JSON.</Trans>
                </p>
            )}
            <div className="flex gap-2">
                <Button
                    disabled={isBusy}
                    onClick={() => {
                        const edited = editedValue(output, text);

                        if (edited.ok) {
                            onSave(edited.value);
                        } else {
                            setIsInvalid(true);
                        }
                    }}
                    size="sm"
                >
                    <Trans>Go on from here in a new run</Trans>
                </Button>
                <Button onClick={onCancel} size="sm" variant="ghost">
                    <Trans>Cancel</Trans>
                </Button>
            </div>
        </div>
    );
};

/** One step of a run: what it was asked, what it answered, and what its owner can do about it. */
const RunStep = ({
    canRepeat,
    isBusy,
    label,
    onAnswer,
    onOpen,
    onRepeat,
    step,
}: {
    /** The run has ended: a new one can start from any of its steps. */
    canRepeat: boolean;
    isBusy: boolean;
    label: string;
    onAnswer: (answer: { choice?: string; text?: string }) => void;
    onOpen?: () => void;
    onRepeat: (output?: unknown) => Promise<void> | void;
    step: RunStepRow;
}) => {
    const { i18n, t } = useLingui();
    const bodyId = useId();
    const isAsking = step.status === "waiting" && step.question !== undefined;
    const [isOpen, setIsOpen] = useState(step.status === "failed");
    const [isEditing, setIsEditing] = useState(false);
    const view = statusViewOf(step.status);
    const hasResult = step.status === "completed" && step.output !== undefined;

    return (
        <li className="border-border/50 border-b py-3 last:border-b-0">
            <button
                aria-controls={bodyId}
                aria-expanded={isOpen}
                className="flex w-full items-center gap-2 text-left"
                onClick={() => {
                    setIsOpen((open) => !open);
                    onOpen?.();
                }}
                type="button"
            >
                {isOpen ? (
                    <CaretDownIcon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                ) : (
                    <CaretRightIcon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                )}
                <span className={`shrink-0 ${view.color}`}>{view.icon}</span>
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{label}</span>
                <span className="text-muted-foreground shrink-0 text-xs">{i18n._(view.label)}</span>
                <span className="text-muted-foreground shrink-0 text-xs">{formatDuration(step.startedAt, step.completedAt)}</span>
            </button>

            {step.error !== undefined && (
                <p className="text-destructive bg-destructive/10 mt-2 ml-6 rounded-lg p-2 text-xs whitespace-pre-wrap" role="alert">
                    {step.error}
                </p>
            )}

            {isAsking && step.question && (
                <div className="mt-3 ml-6">
                    <QuestionCard isSending={isBusy} onAnswer={onAnswer} question={step.question} />
                </div>
            )}

            {isOpen && (
                <div className="mt-3 ml-6 space-y-3" id={bodyId}>
                    {step.usage !== undefined && step.usage.totalTokens > 0 && (
                        <p className="text-muted-foreground text-xs">
                            <Plural one="# token" other="# tokens" value={step.usage.totalTokens} />
                        </p>
                    )}
                    {step.question !== undefined && !isAsking && <ValueView heading="h3" label={t`Question`} value={step.question.text} />}
                    {step.prompt !== undefined && <ValueView heading="h3" label={t`Instructions sent`} value={step.prompt} />}
                    {step.outputOmitted && !hasResult && (
                        <p className="text-muted-foreground text-xs" role="status">
                            <Trans>Loading the result…</Trans>
                        </p>
                    )}
                    {hasResult && !isEditing && <ValueView heading="h3" label={t`Result`} value={step.output} />}
                    {isEditing && (
                        <ResultEditor
                            isBusy={isBusy}
                            onCancel={() => {
                                setIsEditing(false);
                            }}
                            onSave={onRepeat}
                            output={step.output}
                        />
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                        {step.threadId !== undefined && (
                            <Button render={<Link params={{ threadId: step.threadId }} to="/chat/$threadId" />} size="sm" variant="ghost">
                                <Trans>Open the agent&apos;s chat</Trans>
                            </Button>
                        )}
                        {canRepeat && !isEditing && (
                            <Button
                                disabled={isBusy}
                                onClick={() => {
                                    void onRepeat();
                                }}
                                size="sm"
                                variant="outline"
                            >
                                <Trans>Run again from here</Trans>
                            </Button>
                        )}
                        {canRepeat && hasResult && !isEditing && step.nodeType !== "branch" && (
                            <Button
                                disabled={isBusy}
                                onClick={() => {
                                    setIsEditing(true);
                                }}
                                size="sm"
                                variant="outline"
                            >
                                <Trans>Edit the result</Trans>
                            </Button>
                        )}
                    </div>
                </div>
            )}
        </li>
    );
};

export default RunStep;
