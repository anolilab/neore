import type { MessageDescriptor } from "@lingui/core";
import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";
import { useId } from "react";

import { HEADING, SECTION, SMALL_HEADING } from "./public-page";

export interface Question {
    answer: MessageDescriptor;
    question: MessageDescriptor;
}

/** What people ask before they start, at the end of a public page. */
const Questions: FC<{ questions: ReadonlyArray<Question> }> = ({ questions }) => {
    const { i18n, t } = useLingui();
    const titleId = useId();

    return (
        <section aria-labelledby={titleId} className={SECTION}>
            <h2 className={HEADING} id={titleId}>
                {t`Questions`}
            </h2>
            <dl className="border-border mt-9 grid gap-x-16 border-t md:grid-cols-2">
                {questions.map(({ answer, question }) => (
                    <div className="border-border border-b py-7" key={question.id}>
                        <dt className={`${SMALL_HEADING} text-pretty`}>{i18n._(question)}</dt>
                        <dd className="text-muted-foreground mt-2 max-w-[60ch] text-pretty">{i18n._(answer)}</dd>
                    </div>
                ))}
            </dl>
        </section>
    );
};

export default Questions;
