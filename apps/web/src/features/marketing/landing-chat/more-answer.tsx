import { useLingui } from "@lingui/react/macro";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@neore/ui/components/accordion";
import type { FC } from "react";

import Answer from "./answer";
import MadeBy from "./made-by";

const MoreAnswer: FC = () => {
    const { t } = useLingui();
    const entries = [
        {
            answer: t`We never train on your conversations or on what you create. You can export everything at any time.`,
            id: "private",
            question: t`Is my data private?`,
        },
        { answer: <MadeBy />, id: "who", question: t`Who makes Neore?` },
        {
            answer: t`20 text messages a day on fast, low-cost models. Images, video and code execution have their own limits. Premium models need Pro or your own API key.`,
            id: "free",
            question: t`What is in the free plan?`,
        },
        {
            answer: t`Yes. Add keys for AI providers, search tools and messenger bots in the settings.`,
            id: "keys",
            question: t`Can I use my own API keys?`,
        },
        {
            answer: t`An editor next to your chat for documents and code. Changes are versioned, so you can always go back.`,
            id: "canvas",
            question: t`What is the canvas?`,
        },
    ];

    return (
        <Answer id="faq" question={t`Anything else I should know?`} reply={<p>{t`A few things people like to know before they start.`}</p>} split>
            <Accordion className="border-x-0" defaultValue={["private"]}>
                {entries.map(({ answer, id, question }) => (
                    <AccordionItem key={id} value={id}>
                        <AccordionTrigger className="items-center px-0 py-4 text-lg rtl:**:data-[slot=accordion-trigger-icon]:mr-auto rtl:**:data-[slot=accordion-trigger-icon]:ml-0">
                            {question}
                        </AccordionTrigger>
                        <AccordionContent className="text-muted-foreground -mx-2 text-[1.0625rem] leading-relaxed">{answer}</AccordionContent>
                    </AccordionItem>
                ))}
            </Accordion>
        </Answer>
    );
};

export default MoreAnswer;
