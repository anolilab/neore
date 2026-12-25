import { Trans, useLingui } from "@lingui/react/macro";
import type { StepQuestion } from "@neore/backend/workflow/wait-shape";
import { MAX_ANSWER_LENGTH } from "@neore/backend/workflow/wait-shape";
import { Button } from "@ui/components/button";
import { Textarea } from "@ui/components/textarea";
import { useState } from "react";

/** A question the run waits on. The first answer counts, so the card is closed while one is on its way. */
const QuestionCard = ({
    isSending,
    onAnswer,
    question,
}: {
    isSending: boolean;
    onAnswer: (answer: { choice?: string; text?: string }) => void;
    question: StepQuestion;
}) => {
    const { t } = useLingui();
    const [text, setText] = useState("");

    return (
        <section aria-label={t`Question`} className="surface-raised space-y-3 rounded-xl p-4">
            <p className="text-sm whitespace-pre-wrap">{question.text}</p>
            {question.allowText && (
                <Textarea
                    aria-label={t`Your answer`}
                    disabled={isSending}
                    maxLength={MAX_ANSWER_LENGTH}
                    onChange={(event) => {
                        setText(event.target.value);
                    }}
                    placeholder={question.choices.length > 0 ? t`Add a note (optional)` : t`Your answer`}
                    rows={3}
                    value={text}
                />
            )}
            <div className="flex flex-wrap gap-2">
                {question.choices.map((choice) => (
                    <Button
                        disabled={isSending}
                        key={choice}
                        onClick={() => {
                            onAnswer({ choice, ...(text.trim() !== "" && { text }) });
                        }}
                        size="sm"
                        variant="outline"
                    >
                        {choice}
                    </Button>
                ))}
                {question.allowText && (
                    <Button
                        disabled={isSending || text.trim() === ""}
                        onClick={() => {
                            onAnswer({ text });
                        }}
                        size="sm"
                    >
                        <Trans>Send answer</Trans>
                    </Button>
                )}
            </div>
        </section>
    );
};

export default QuestionCard;
