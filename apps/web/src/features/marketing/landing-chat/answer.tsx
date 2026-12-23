import { Message, MessageContent } from "@neore/ui/components/ai-elements/message";
import cn from "@neore/ui/utils/cn";
import type { FC, ReactNode } from "react";
import { useId } from "react";

import { BeamBranch } from "./beam";
import { BESIDE_BEAM } from "./column";

interface TopicProps {
    children: ReactNode;
    /** The slat of the beam that becomes the line above this topic, 0 violet to 6 red. */
    colour: number;
    id?: string;
}

/** One colour of the beam: a question and its answer, or two when the second follows from the first. */
export const Topic: FC<TopicProps> = ({ children, colour, id }) => (
    <div className="relative overflow-clip" id={id}>
        <BeamBranch leaving={colour} />
        {children}
    </div>
);

interface AnswerProps {
    children: ReactNode;
    id: string;
    question: string;
    /** What Neore answers, before the part you can use. */
    reply: ReactNode;
    /** Puts the reply beside its part instead of above it, for a part that is no wider than a card. */
    split?: boolean;
}

/** One turn of the page: a visitor's question in the app's own bubble, and Neore's answer with a part of the app in it. */
const Answer: FC<AnswerProps> = ({ children, id, question, reply, split = false }) => {
    const questionId = useId();

    return (
        <section aria-labelledby={questionId} className="relative outline-none not-first-of-type:-mt-6 md:not-first-of-type:-mt-14" id={id} tabIndex={-1}>
            <div className={cn(BESIDE_BEAM, "flex flex-col gap-10 pt-16 pb-20 md:pt-32 md:pb-14")}>
                <Message from="user">
                    <MessageContent className="group-[.is-user]:surface-flat text-[clamp(1.75rem,4vw,3rem)] leading-[1.1] font-semibold tracking-[-0.04em] group-[.is-user]:rounded-xl group-[.is-user]:bg-(--surface-flat) group-[.is-user]:px-5 group-[.is-user]:py-4 max-md:max-w-[88%] md:group-[.is-user]:px-7 md:group-[.is-user]:py-5 rtl:group-[.is-user]:mr-auto rtl:group-[.is-user]:ml-0">
                        <h2 id={questionId}>{question}</h2>
                    </MessageContent>
                </Message>
                <Message className={split ? "grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)] lg:gap-16" : "gap-8"} from="assistant">
                    <div className="max-w-[44rem] text-xl leading-normal text-pretty">{reply}</div>
                    <div className="min-w-0">{children}</div>
                </Message>
            </div>
        </section>
    );
};

export default Answer;
