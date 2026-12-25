import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import AnthropicMono from "@lobehub/icons/es/Anthropic/components/Mono";
import GoogleMono from "@lobehub/icons/es/Google/components/Mono";
import GroqMono from "@lobehub/icons/es/Groq/components/Mono";
import MistralMono from "@lobehub/icons/es/Mistral/components/Mono";
import OpenAIMono from "@lobehub/icons/es/OpenAI/components/Mono";
import XAIMono from "@lobehub/icons/es/XAI/components/Mono";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@neore/ui/components/accordion";
import { buttonVariants } from "@neore/ui/components/button";
import { ToggleGroup, ToggleGroupItem } from "@neore/ui/components/toggle-group";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";
import { useState } from "react";

import { LinkButton } from "@/components/link-button";
import useInviteOnly from "@/features/auth/hooks/use-invite-only";

import { SALES_HREF } from "../landing-chat/site-links";
import PublicPage, { HEADING, SECTION, SMALL_HEADING } from "./public-page";

const providers = [
    { description: msg`GPT-4o, GPT-4o Mini, o1, o3, DALL-E, Whisper`, icon: OpenAIMono, name: "OpenAI" },
    { description: msg`Gemini 2.5 Pro, Flash, Imagen, Veo, text-embedding`, icon: GoogleMono, name: "Google" },
    { description: msg`Claude Opus, Sonnet, Haiku — latest model family`, icon: AnthropicMono, name: "Anthropic" },
    { description: msg`Grok 3, Grok 3 Mini — real-time knowledge`, icon: XAIMono, name: "xAI" },
    { description: msg`LLaMA, Mixtral, Gemma — fastest inference`, icon: GroqMono, name: "Groq" },
    { description: msg`Mistral Large, Medium, Small, Codestral`, icon: MistralMono, name: "Mistral" },
];

const features = [
    {
        description: msg`One API endpoint, any model. Switch providers with a single parameter — no SDK changes, no migration headaches. OpenAI-compatible format.`,
        title: msg`One endpoint. Every model.`,
    },
    {
        description: msg`Automatic query classification (Simple/Standard/Complex/Reasoning) routes each request to the optimal model. Health-aware fallback with circuit breaker pattern ensures 99.9% uptime.`,
        title: msg`The right model, every time.`,
    },
    {
        description: msg`Real-time token counting, per-request cost calculation, and daily usage aggregation. D1-backed analytics with Prometheus metrics endpoint. Know exactly what you spend.`,
        title: msg`Track every token and dollar.`,
    },
];

const technicalFeatures = [
    {
        description: msg`Request validation, content filtering, and HMAC-SHA256 authentication on every request.`,
        title: msg`Content safety`,
    },
    {
        description: msg`Automatic provider health tracking with circuit breaker pattern. Failed providers are bypassed within 30 seconds.`,
        title: msg`Circuit breakers`,
    },
    {
        description: msg`Model pricing from models.dev, KV-cached for 24 hours. Automatic cost calculation in microdollars.`,
        title: msg`Auto pricing`,
    },
    {
        description: msg`KV-backed rate limiting per user and tier. Configurable burst and sustained limits.`,
        title: msg`Rate limiting`,
    },
    {
        description: msg`Bring your own API keys for any supported provider. Keys are encrypted at rest and never logged.`,
        title: msg`BYOK support`,
    },
    {
        description: msg`Runs on Cloudflare Workers — sub-50ms cold starts, 300+ edge locations worldwide.`,
        title: msg`Edge deployed`,
    },
];

const apiEndpoints = [
    { description: msg`Text generation with streaming support`, method: "POST", path: "/v1/chat/completions" },
    { description: msg`Vector embeddings for any text`, method: "POST", path: "/v1/embeddings" },
    { description: msg`Video generation (Runway, Luma, Kling)`, method: "POST", path: "/v1/videos" },
    { description: msg`List all available models and pricing`, method: "GET", path: "/v1/models" },
    { description: msg`Query usage analytics and costs`, method: "GET", path: "/v1/usage" },
    { description: msg`Prompt cache management`, method: "DELETE", path: "/v1/cache" },
];

const pricingTiers = [
    {
        annualPrice: 0,
        cta: msg`Start building`,
        description: msg`For side projects and experimentation.`,
        features: [msg`1,000 requests/day`, msg`All providers`, msg`Smart routing`, msg`Usage dashboard`, msg`Community support`],
        monthlyPrice: 0,
        id: "free",
        name: msg`Free`,
    },
    {
        annualPrice: 29,
        cta: msg`Start free trial`,
        description: msg`For production applications.`,
        features: [
            msg`50,000 requests/day`,
            msg`All providers + BYOK`,
            msg`Smart routing + fallback`,
            msg`Real-time analytics`,
            msg`Webhook notifications`,
            msg`Priority support`,
        ],
        monthlyPrice: 39,
        id: "pro",
        name: msg`Pro`,
    },
    {
        annualPrice: 99,
        cta: msg`Start free trial`,
        description: msg`For teams shipping AI products.`,
        features: [
            msg`Unlimited requests`,
            msg`Everything in Pro`,
            msg`Custom rate limits`,
            msg`SSO & team management`,
            msg`SLA guarantee`,
            msg`Dedicated support`,
        ],
        monthlyPrice: 129,
        id: "team",
        name: msg`Team`,
    },
    {
        annualPrice: null,
        cta: msg`Contact sales`,
        description: msg`Custom deployment for your org.`,
        features: [
            msg`Everything in Team`,
            msg`On-premise option`,
            msg`Custom integrations`,
            msg`Dedicated infrastructure`,
            msg`99.99% SLA`,
            msg`24/7 support`,
        ],
        monthlyPrice: null,
        id: "enterprise",
        name: msg`Enterprise`,
    },
];

const faqItems = [
    {
        answer: msg`Neore Gateway is a unified LLM API proxy that sits between your application and AI providers like OpenAI, Google, Anthropic, xAI, Groq, and Mistral. It provides smart model routing, automatic fallback, usage tracking, and cost optimization — all through a single, OpenAI-compatible API endpoint.`,
        question: msg`What is Neore Gateway?`,
    },
    {
        answer: msg`Yes. Neore Gateway uses an OpenAI-compatible API format. If your application already uses the OpenAI SDK, you only need to change the base URL and API key. No code changes to your prompts, tools, or streaming logic.`,
        question: msg`Is it compatible with the OpenAI SDK?`,
    },
    {
        answer: msg`Neore Gateway supports OpenAI (GPT-4o, o1, o3, DALL-E), Google (Gemini 2.5, Imagen, Veo), Anthropic (Claude 4), xAI (Grok 3), Groq (LLaMA, Mixtral), Mistral (Large, Codestral), and more via OpenRouter. New providers are added regularly.`,
        question: msg`Which providers are supported?`,
    },
    {
        answer: msg`Smart routing automatically classifies each query by complexity (Simple, Standard, Complex, Reasoning) and routes it to the optimal model based on capability, cost, and provider health. If a provider is down, the circuit breaker triggers automatic fallback within 30 seconds.`,
        question: msg`How does smart routing work?`,
    },
    {
        answer: msg`Yes. You can bring your own API keys for any supported provider. Keys are encrypted at rest, never logged, and passed directly to the provider. This lets you use your own billing relationship while still benefiting from routing, analytics, and fallback.`,
        question: msg`Can I use my own API keys?`,
    },
    {
        answer: msg`Neore Gateway runs on Cloudflare Workers at 300+ edge locations. Cold start is under 50ms. The proxy overhead is typically 5-15ms. Provider response times are the main latency factor, and smart routing selects the fastest healthy provider for each request.`,
        question: msg`What's the latency overhead?`,
    },
];

const codeExample = `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://gateway.neore.ai/v1",
  apiKey: process.env.NEORE_API_KEY,
});

const response = await client.chat.completions.create({
  model: "auto", // smart routing picks the best model
  messages: [
    { role: "user", content: "Explain quantum computing" }
  ],
  stream: true,
});

for await (const chunk of response) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
}`;

const ANNUAL = "annual";
const MONTHLY = "monthly";

const Pricing: FC<{ signUpHref: string }> = ({ signUpHref }) => {
    const { i18n, t } = useLingui();
    const [billing, setBilling] = useState(ANNUAL);

    return (
        <section aria-labelledby="gateway-pricing" className={SECTION} id="pricing">
            <h2 className={HEADING} id="gateway-pricing">
                {t`Pay for what you use`}
            </h2>
            <div className="mt-5 mb-9 flex flex-wrap items-end justify-between gap-x-12 gap-y-6">
                <p className="text-muted-foreground max-w-[56ch] text-lg text-pretty">
                    {t`Free tier to start. Scale as you grow. Provider costs passed through at cost — you only pay for the gateway.`}
                </p>
                <ToggleGroup
                    aria-label={t`Billing`}
                    onValueChange={(values) => {
                        const next = values?.[0];

                        if (next) {
                            setBilling(next);
                        }
                    }}
                    spacing={1}
                    value={[billing]}
                >
                    <ToggleGroupItem className="h-11 px-4 text-base aria-pressed:font-semibold" value={MONTHLY}>
                        {t`Monthly`}
                    </ToggleGroupItem>
                    <ToggleGroupItem className="h-11 px-4 text-base aria-pressed:font-semibold" value={ANNUAL}>
                        {t`Annual`} <span className="text-muted-foreground font-normal">{t`Save 25%`}</span>
                    </ToggleGroupItem>
                </ToggleGroup>
            </div>
            <ul className="border-border grid gap-x-8 border-t sm:grid-cols-2 lg:grid-cols-4">
                {pricingTiers.map((tier) => (
                    <li className="border-border flex flex-col border-b py-7" key={tier.id}>
                        <h3 className={SMALL_HEADING}>{i18n._(tier.name)}</h3>
                        <p className="text-muted-foreground mt-1 lg:min-h-12">{i18n._(tier.description)}</p>
                        <p className="my-6 text-5xl leading-none font-semibold tracking-[-0.05em]">
                            {tier.monthlyPrice === null ? (
                                t`Custom`
                            ) : (
                                <>
                                    ${billing === ANNUAL ? tier.annualPrice : tier.monthlyPrice}
                                    <span className="text-muted-foreground text-base font-normal tracking-normal"> /{t`mo`}</span>
                                </>
                            )}
                        </p>
                        <ul className="mb-7 flex-1 space-y-1.5">
                            {tier.features.map((feature) => (
                                <li key={feature.id}>{i18n._(feature)}</li>
                            ))}
                        </ul>
                        {tier.monthlyPrice === null ? (
                            <a className={cn(buttonVariants({ size: "xl", variant: "outline" }))} href={SALES_HREF}>
                                {i18n._(tier.cta)}
                            </a>
                        ) : (
                            <LinkButton size="xl" to={signUpHref} variant="outline">
                                {i18n._(tier.cta)}
                            </LinkButton>
                        )}
                    </li>
                ))}
            </ul>
        </section>
    );
};

const GatewayLandingPage: FC = () => {
    const { i18n, t } = useLingui();
    // Registration is invite-only unless the backend says otherwise: the calls to action then lead to sign-in.
    const { signUpHref } = useInviteOnly();

    return (
        <PublicPage
            action={
                <LinkButton size="xl" to={signUpHref}>
                    {t`Get API key`}
                </LinkButton>
            }
            ground="gateway"
            lead={
                <p>
                    {t`Unified access to OpenAI, Google, Anthropic, xAI, Groq, and Mistral through a single endpoint. Smart routing, automatic fallback, real-time usage tracking, and cost optimization — built on Cloudflare Workers.`}
                </p>
            }
            title={
                <Trans>
                    One API.
                    <br />
                    Every LLM.
                </Trans>
            }
        >
            <section aria-labelledby="gateway-api" className={SECTION}>
                <div className="grid gap-x-16 gap-y-9 lg:grid-cols-[5fr_7fr] lg:items-start">
                    <div>
                        <h2 className={HEADING} id="gateway-api">
                            {t`OpenAI-compatible API`}
                        </h2>
                        <p className="text-muted-foreground mt-5 mb-7 text-lg text-pretty">
                            {t`Drop-in replacement for the OpenAI SDK. Change one line and access every provider.`}
                        </p>
                        <LinkButton size="xl" to="/docs/api" variant="outline">
                            {t`Read the docs`}
                        </LinkButton>
                    </div>
                    {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be reachable by keyboard */}
                    <pre className="dark bg-card text-foreground overflow-x-auto rounded-xl p-6 font-mono text-sm leading-relaxed" dir="ltr" tabIndex={0}>
                        <code>{codeExample}</code>
                    </pre>
                </div>
                <ul className="border-border mt-14 border-t">
                    {apiEndpoints.map(({ description, method, path }) => (
                        <li
                            className="border-border grid gap-x-6 border-b py-4 sm:grid-cols-[5rem_minmax(0,18rem)_minmax(0,1fr)] sm:items-baseline"
                            key={`${method} ${path}`}
                        >
                            <span className="text-muted-foreground font-mono text-sm">{method}</span>
                            <code className="font-mono text-sm">{path}</code>
                            <span className="text-muted-foreground">{i18n._(description)}</span>
                        </li>
                    ))}
                </ul>
            </section>
            <section aria-labelledby="gateway-providers" className={SECTION} id="providers">
                <h2 className={HEADING} id="gateway-providers">
                    {t`Every provider. One SDK.`}
                </h2>
                <ul className="border-border mt-9 grid gap-x-8 border-t sm:grid-cols-2 lg:grid-cols-3">
                    {providers.map((provider) => (
                        <li className="border-border border-b py-7" key={provider.name}>
                            <h3 className={`${SMALL_HEADING} flex items-center gap-2.5`} translate="no">
                                <provider.icon aria-hidden="true" size={22} />
                                {provider.name}
                            </h3>
                            <p className="text-muted-foreground mt-2 text-pretty">{i18n._(provider.description)}</p>
                        </li>
                    ))}
                </ul>
            </section>
            <section aria-labelledby="gateway-features" className={SECTION} id="features">
                <h2 className={HEADING} id="gateway-features">
                    {t`Route, track, optimize`}
                </h2>
                <ul className="border-border mt-9 border-t">
                    {features.map((feature) => (
                        <li className="border-border grid gap-x-16 gap-y-2 border-b py-8 lg:grid-cols-[5fr_7fr] lg:items-baseline" key={feature.title.id}>
                            <h3 className="text-2xl leading-tight font-semibold tracking-[-0.03em]">{i18n._(feature.title)}</h3>
                            <p className="text-muted-foreground max-w-[62ch] min-w-0 text-lg text-pretty wrap-anywhere">{i18n._(feature.description)}</p>
                        </li>
                    ))}
                </ul>
                <ul className="grid gap-x-8 gap-y-9 pt-12 sm:grid-cols-2 lg:grid-cols-3">
                    {technicalFeatures.map((feature) => (
                        <li key={feature.title.id}>
                            <h3 className={SMALL_HEADING}>{i18n._(feature.title)}</h3>
                            <p className="text-muted-foreground mt-1.5 text-pretty">{i18n._(feature.description)}</p>
                        </li>
                    ))}
                </ul>
            </section>
            <Pricing signUpHref={signUpHref} />
            <section aria-labelledby="gateway-questions" className={SECTION} id="faq">
                <h2 className={HEADING} id="gateway-questions">
                    {t`Questions`}
                </h2>
                <Accordion className="border-border mt-9 rounded-none border-0 border-t">
                    {faqItems.map((item) => (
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

export default GatewayLandingPage;
