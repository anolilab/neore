import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@neore/ui/components/accordion";
import type { FC } from "react";

import { LinkButton } from "@/components/link-button";
import useInviteOnly from "@/features/auth/hooks/use-invite-only";

import PublicPage, { HEADING, SECTION, SMALL_HEADING } from "./public-page";

/** What a key can be allowed to read or change: the scopes of the API, in the order of the documentation. */
const REACH = [
    { description: msg`Ask any text model you can use in the app, start a chat or carry one on, stream the reply, and stop it.`, name: msg`Chat` },
    { description: msg`List your chats and read their messages.`, name: msg`Saved chats` },
    { description: msg`Run a skill with an input, the same way /name does in the app.`, name: msg`Skills` },
    { description: msg`Create a task with a schedule, start it now, and read how the run went.`, name: msg`Tasks` },
    { description: msg`Start a workflow with its inputs, wait for the result, or cancel it.`, name: msg`Workflows` },
    { description: msg`Upload a document and search what you have uploaded.`, name: msg`Knowledge base` },
    { description: msg`Search what Neore remembers about you, and read one entry.`, name: msg`Memories` },
    { description: msg`Replies, tokens and cost by day, model, project or skill.`, name: msg`Usage` },
];

const KEY_RULES = [
    {
        description: msg`Read and write are separate for each kind of data. A key that may write a chat cannot read it unless you say so.`,
        title: msg`Only what you allow`,
    },
    { description: msg`The full key is shown when you create it. After that only its first characters are readable, also for us.`, title: msg`Shown once` },
    { description: msg`Pick an end date between 7 and 365 days, or none. A revoked key stops with its next request.`, title: msg`Ends when you want` },
    { description: msg`120 reads and 30 writes a minute for each key. Messages count toward the same daily limit as in the app.`, title: msg`Clear limits` },
];

const QUESTIONS = [
    {
        answer: msg`No. It has its own endpoints, because it does more than answer a prompt: it knows your chats, skills, tasks and documents. The documentation has every endpoint, and there is an OpenAPI file.`,
        question: msg`Is it compatible with the OpenAI SDK?`,
    },
    {
        answer: msg`Yes. A chat started from a script is in your list like any other, and you can go on with it there.`,
        question: msg`Do I see these chats in the app?`,
    },
    {
        answer: msg`Yes. Send an idempotency key with the request. For 24 hours, a repeat with the same key and body gets the first answer back. If the first try broke off before its outcome was known, the answer says so and you decide.`,
        question: msg`Can I safely repeat a request?`,
    },
    {
        answer: msg`It is part of the public repository, and you build it yourself for now. The documentation has the two commands.`,
        question: msg`How do I get the command line tool?`,
    },
];

const CHAT_EXAMPLE = String.raw`# Start a chat. The answer has a stream token.
curl -X POST "$NEORE_API_URL/api/v1/chat" \
  -H "Authorization: Bearer $NEORE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"Summarise the Rust 2024 edition changes"}'

# Stream the reply, one JSON object per line.
curl -N -X POST "$NEORE_API_URL/api/v1/chat/stream" \
  -H "Authorization: Bearer $NEORE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"streamToken":"<token from above>"}'`;

const TERMINAL_EXAMPLE = String.raw`neore chat "What changed in my tasks today?"

neore kb upload ./handbook.pdf
neore kb search "vacation policy"

neore tasks create --title "Weekly digest" \
  --instructions "Sum up last week's open issues" \
  --cron "0 8 * * 1" --timezone Europe/Berlin

neore usage --days 7 --by project`;

const MCP_EXAMPLE = String.raw`claude mcp add --transport http neore \
  "$NEORE_API_URL/api/v1/mcp" \
  --header "Authorization: Bearer $NEORE_API_KEY"`;

const Code: FC<{ children: string; label: string }> = ({ children, label }) => (
    <pre
        aria-label={label}
        className="dark bg-card text-foreground focus-visible:ring-ring overflow-x-auto rounded-xl p-6 font-mono text-sm leading-relaxed outline-none focus-visible:ring-2"
        dir="ltr"
        role="group"
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be reachable by keyboard
        tabIndex={0}
    >
        <code>{children}</code>
    </pre>
);

/** A heading with its text beside an example. */
const Example: FC<{ code: string; id: string; text: string; title: string }> = ({ code, id, text, title }) => (
    <section aria-labelledby={id} className={SECTION}>
        <div className="grid gap-x-16 gap-y-9 lg:grid-cols-[5fr_7fr] lg:items-start">
            <div>
                <h2 className={HEADING} id={id}>
                    {title}
                </h2>
                <p className="text-muted-foreground mt-5 max-w-[48ch] text-lg text-pretty">{text}</p>
            </div>
            <Code label={title}>{code}</Code>
        </div>
    </section>
);

const DevelopersPage: FC = () => {
    const { i18n, t } = useLingui();
    // Registration is invite-only unless the backend says otherwise: the call to action then leads to sign-in.
    const { signUpHref } = useInviteOnly();

    return (
        <PublicPage
            action={
                <div className="flex flex-wrap gap-3">
                    <LinkButton size="xl" to={signUpHref}>
                        {t`Get a key`}
                    </LinkButton>
                    <LinkButton size="xl" to="/docs/api" variant="outline">
                        {t`Read the docs`}
                    </LinkButton>
                </div>
            }
            ground="developers"
            lead={<p>{t`One key gives a script, your terminal or another agent the chats, skills, tasks and documents you have in the app.`}</p>}
            title={t`Neore in your own code`}
            titleSize="long"
        >
            <Example
                code={CHAT_EXAMPLE}
                id="developers-api"
                text={t`Two requests: one starts the chat, one streams the reply. The chat is in your list when you open the app, and you can go on with it there.`}
                title={t`Ask from a script`}
            />
            <section aria-labelledby="developers-reach" className={SECTION}>
                <h2 className={HEADING} id="developers-reach">
                    {t`What a key can reach`}
                </h2>
                <dl className="border-border mt-9 border-t">
                    {REACH.map((entry) => (
                        <div className="border-border grid gap-x-16 gap-y-1 border-b py-6 lg:grid-cols-[5fr_7fr] lg:items-baseline" key={entry.name.id}>
                            <dt className="text-2xl leading-tight font-semibold tracking-[-0.03em]">{i18n._(entry.name)}</dt>
                            <dd className="text-muted-foreground max-w-[62ch] text-lg text-pretty">{i18n._(entry.description)}</dd>
                        </div>
                    ))}
                </dl>
            </section>
            <Example
                code={TERMINAL_EXAMPLE}
                id="developers-terminal"
                text={t`The neore command does the same from a shell, a cron job or your CI. Every command that calls the API can answer in JSON.`}
                title={t`Or from the terminal`}
            />
            <Example
                code={MCP_EXAMPLE}
                id="developers-agents"
                text={t`Neore is an MCP server too. Another agent, such as Claude Code, can look things up in your chats, tasks, documents and memories. It can only write if you gave its key that right.`}
                title={t`Let another agent look things up`}
            />
            <section aria-labelledby="developers-keys" className={SECTION}>
                <h2 className={HEADING} id="developers-keys">
                    {t`Your keys, your rules`}
                </h2>
                <ul className="mt-9 grid gap-x-8 gap-y-9 sm:grid-cols-2 lg:grid-cols-4">
                    {KEY_RULES.map((rule) => (
                        <li key={rule.title.id}>
                            <h3 className={SMALL_HEADING}>{i18n._(rule.title)}</h3>
                            <p className="text-muted-foreground mt-1.5 text-pretty">{i18n._(rule.description)}</p>
                        </li>
                    ))}
                </ul>
            </section>
            <section aria-labelledby="developers-questions" className={SECTION}>
                <h2 className={HEADING} id="developers-questions">
                    {t`Questions`}
                </h2>
                <Accordion className="border-border mt-9 rounded-none border-0 border-t">
                    {QUESTIONS.map((item) => (
                        <AccordionItem className="border-border border-b" key={item.question.id}>
                            <AccordionTrigger className="focus-visible:ring-ring items-center px-0 py-5 text-lg font-semibold focus-visible:ring-2 focus-visible:ring-inset">
                                {i18n._(item.question)}
                            </AccordionTrigger>
                            <AccordionContent className="text-muted-foreground max-w-[70ch] px-0 pb-6 text-base text-pretty">
                                {i18n._(item.answer)}
                            </AccordionContent>
                        </AccordionItem>
                    ))}
                </Accordion>
            </section>
        </PublicPage>
    );
};

export default DevelopersPage;
