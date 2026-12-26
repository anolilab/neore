/**
 * Whose language each mail is written in (`./AGENTS.md`):
 *
 * - a mail that answers a request of the reader: the language of that request, from its cookie or `Accept-Language`;
 * - a mail with no request behind it: the language stored for the person (`userSettings.appLanguage`);
 * - an invitation: the invited person's stored language if they have an account, else the inviter's.
 *
 * Every value that picks a language comes from somebody else's request or row, so each is tried with the values that should not work.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { env, jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import type { EmailLocale } from "./locale";

const { callOnShard, stored } = vi.hoisted(() => {
    const languages = new Map<string, unknown>();

    return {
        callOnShard: vi.fn(async (_reference: unknown, { userId }: { userId: string }) => languages.get(userId) ?? null),
        stored: languages,
    };
});

vi.mock("../lib/cross-shard", () => {
    return { callOnShard };
});

vi.mock("../env", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../env")>()), SITE_URL: "https://neore.test" };
});

const { buildAuthOptions } = await import("../auth");
const { chooseInvitationLocale, deliverOrganizationInvite, sendDomainProofMissing, sendOrganizationInvite, sendTwoFactorChanged } = await import("./functions");

interface Queued {
    html: string;
    subject: string;
    text: string;
    to: string;
}

const messages = (): Queued[] =>
    jobsQueueMessages.flatMap(({ body }) => (body.functionPath === "email_functions:deliverEmail" ? [(body.args as { message: Queued }).message] : []));
const jobs = (name: string) => jobsQueueMessages.filter(({ body }) => body.functionPath === name);

beforeEach(() => {
    jobsQueueMessages.length = 0;
    stored.clear();
    callOnShard.mockClear();
    env.MAIL_FROM = "Neore <noreply@neore.test>";
    vi.stubEnv("SITE_URL", "https://neore.test");
});

afterEach(() => {
    vi.unstubAllEnvs();
});

const options = buildAuthOptions();
const request = (headers: Record<string, string>) => new Request("https://neore.test/api/auth/x", { headers, method: "POST" });

/** The senders better-auth calls, called as it calls them. */
const callbacks = {
    magicLink: async (headers: Record<string, string>) => {
        const plugin = options.plugins?.find((item) => item.id === "magic-link") as unknown as {
            options: { sendMagicLink: (data: unknown, ctx: unknown) => Promise<void> };
        };

        await plugin.options.sendMagicLink(
            { email: "u@ex.test", token: "t", url: "https://neore.test/api/auth/magic-link/verify?token=t" },
            { headers: new Headers(headers), request: request(headers) },
        );
    },
    otp: async (headers: Record<string, string>) => {
        const plugin = options.plugins?.find((item) => item.id === "email-otp") as unknown as {
            options: { sendVerificationOTP: (data: unknown, ctx: unknown) => Promise<void> };
        };

        await plugin.options.sendVerificationOTP(
            { email: "u@ex.test", otp: "123456", type: "email-verification" },
            { headers: new Headers(headers), request: request(headers) },
        );
    },
    reset: async (headers: Record<string, string>) => {
        await options.emailAndPassword?.sendResetPassword?.(
            { token: "t", url: "https://neore.test/api/auth/reset-password/t", user: { email: "u@ex.test" } as never },
            request(headers),
        );
    },
    verify: async (headers: Record<string, string>) => {
        await options.emailVerification?.sendVerificationEmail?.(
            { token: "t", url: "https://neore.test/api/auth/verify-email?token=t", user: { email: "u@ex.test" } as never },
            request(headers),
        );
    },
};

const REQUEST_SUBJECTS: Record<string, Record<string, string>> = {
    magicLink: { de: "Bei deinem Konto anmelden", en: "Sign in to your account", ja: "アカウントにサインイン", pl: "Zaloguj się na swoje konto" },
    otp: {
        de: "Verifiziere deine E-Mail-Adresse",
        en: "Verify your email address",
        ja: "メールアドレスを認証してください",
        pl: "Zweryfikuj swój adres e-mail",
    },
    reset: { de: "Passwort zurücksetzen", en: "Reset your password", ja: "パスワードをリセット", pl: "Zresetuj hasło" },
    verify: {
        de: "Verifiziere deine E-Mail-Adresse",
        en: "Verify your email address",
        ja: "メールアドレスを認証してください",
        pl: "Zweryfikuj swój adres e-mail",
    },
};

describe.each(Object.keys(callbacks) as (keyof typeof callbacks)[])("the mail for a request (%s)", (kind) => {
    it.each(["de", "en", "ja", "pl"])("is written in the language of the request's locale cookie (%s)", async (language) => {
        await callbacks[kind]({ "accept-language": "fr", cookie: `neore.session_token=abc; locale=${language}` });

        expect(messages()).toHaveLength(1);
        expect(messages()[0]).toMatchObject({ subject: REQUEST_SUBJECTS[kind]![language], to: "u@ex.test" });
        expect(messages()[0]?.html).toContain(`lang="${language}"`);
        // Never the stored language: a request answers itself.
        expect(callOnShard).not.toHaveBeenCalled();
    });

    it("is written in the Accept-Language of the request when there is no cookie, by weight and by the primary language", async () => {
        await callbacks[kind]({ "accept-language": "ru, pl-PL;q=0.9, de;q=0.5" });

        expect(messages()[0]?.subject).toBe(REQUEST_SUBJECTS[kind]!["pl"]);
    });

    it.each([
        ["a cookie of a language we do not have", { cookie: "locale=ru" }],
        ["a cookie holding a path", { cookie: "locale=../../etc" }],
        ["a very long cookie", { cookie: `locale=${"de".repeat(5000)}` }],
        ["an unknown tag", { "accept-language": "tlh" }],
        ["a path as the tag", { "accept-language": "../" }],
        ["a very long header", { "accept-language": "x".repeat(100_000) }],
        ["no header at all", {}],
    ])("is written in English for %s", async (_name, headers) => {
        await callbacks[kind](headers);

        expect(messages()[0]?.subject).toBe(REQUEST_SUBJECTS[kind]!["en"]);
        expect(messages()[0]?.html).toContain('lang="en"');
    });

    it.each([
        ["de-AT", "de"],
        ["pt-BR", "pt"],
        ["zh-TW", "zh"],
    ])("reads the tag %s as %s", async (tag, language) => {
        await callbacks[kind]({ "accept-language": tag });

        expect(messages()[0]?.html).toContain(`lang="${language}"`);
    });
});

describe("the mail about a two-factor change", () => {
    it.each([
        [true, "de", "Die Zwei-Faktor-Anmeldung wurde eingeschaltet"],
        [false, "de", "Die Zwei-Faktor-Anmeldung wurde ausgeschaltet"],
        [true, "zh", "双重验证已开启"],
        [false, "en", "Two-factor sign-in was turned off"],
    ] as const)("turned on: %s, in %s", async (enabled, locale, subject) => {
        await sendTwoFactorChanged({ enabled, locale, to: "u@ex.test" });

        expect(messages()[0]).toMatchObject({ subject, to: "u@ex.test" });
        expect(messages()[0]?.html).toContain(`lang="${locale}"`);
    });
});

describe("the mails without a request", () => {
    it("tell the owner of a domain in the language stored for them, with the date in it", async () => {
        await sendDomainProofMissing({ domain: "acme.com", isLapsed: false, lapsesAt: Date.UTC(2026, 11, 31), locale: "es", to: "o@ex.test" });

        expect(messages()[0]?.subject).toBe("Falta el registro DNS de acme.com");
        expect(messages()[0]?.text).toContain("antes del 31 de diciembre de 2026");
    });
});

describe("the invitation", () => {
    const invite = {
        invitationId: "inv-1",
        inviterEmail: "dana@ex.test",
        inviterId: "user-inviter",
        inviterName: "Dana",
        organizationName: "Acme Corp",
        role: "admin",
        to: "lena@ex.test",
    };
    const context = (existing: string | null) => {
        return { runQuery: vi.fn(async () => existing) };
    };
    const deliver = async (existing: string | null, requestLocale?: string) => {
        jobsQueueMessages.length = 0;
        await (deliverOrganizationInvite as unknown as { handler: (ctx: unknown, args: unknown) => Promise<null> }).handler(context(existing), {
            ...invite,
            ...(requestLocale !== undefined && { requestLocale }),
        });

        return messages()[0]!;
    };

    it("is written in the language stored for the invited person when they have an account", async () => {
        stored.set("user-lena", "de");
        stored.set("user-inviter", "ja");

        const mail = await deliver("user-lena", "fr");

        expect(mail.subject).toBe("Dana lädt dich ein, Acme Corp beizutreten");
        expect(mail.text).toContain("als Administrator");
        // Without a language: opening it must not switch the reader's app.
        expect(mail.text).toContain("https://neore.test/auth/accept-invitation/inv-1");
    });

    it("is written in the inviter's language when the invited address has no account", async () => {
        stored.set("user-inviter", "ja");

        const mail = await deliver(null, "fr");

        expect(mail.subject).toBe("Dana さんから Acme Corp への招待");
        expect(mail.text).toContain("https://neore.test/auth/accept-invitation/inv-1");
    });

    it("is written in the language the inviter's own request was made in when nothing is stored", async () => {
        await expect(deliver(null, "fr")).resolves.toHaveProperty("subject", "Dana vous invite à rejoindre Acme Corp");
        await expect(deliver("user-lena", "pt-BR")).resolves.toHaveProperty("subject", "Dana convidou você para participar de Acme Corp");
    });

    it.each([undefined, "ru", "../", "x".repeat(400)])("is written in English when nothing names a language (%j)", async (requestLocale) => {
        const mail = await deliver(null, requestLocale);

        expect(mail.subject).toBe("Dana invited you to join Acme Corp");
        expect(mail.text).toContain("https://neore.test/auth/accept-invitation/inv-1");
    });

    it("still goes out when no stored language can be read, in the language of the inviter's request", async () => {
        callOnShard.mockRejectedValue(new Error("the shard is on the old code"));

        const mail = await deliver("user-lena", "de");

        callOnShard.mockImplementation(async (_reference: unknown, { userId }: { userId: string }) => stored.get(userId) ?? null);

        expect(mail.html).toContain('lang="de"');
    });

    it("still goes out when whether the address has an account cannot be read", async () => {
        stored.set("user-inviter", "it");
        await (deliverOrganizationInvite as unknown as { handler: (ctx: unknown, args: unknown) => Promise<null> }).handler(
            { runQuery: vi.fn().mockRejectedValue(new Error("no answer")) },
            invite,
        );

        expect(messages()[0]?.subject).toBe("Dana ti invita a unirti a Acme Corp");
    });

    it("has a subject of one line, whatever was typed as a name", async () => {
        await (deliverOrganizationInvite as unknown as { handler: (ctx: unknown, args: unknown) => Promise<null> }).handler(context(null), {
            ...invite,
            organizationName: "Acme\r\nCorp",
        });

        expect(messages()[0]?.subject).toBe("Dana invited you to join Acme Corp");
    });

    it("chooses in that order, and never lets the person's own name or address pick it", () => {
        const choose = (inviteeStored: EmailLocale | null, inviterStored: EmailLocale | null, requestLocale: EmailLocale | null) =>
            chooseInvitationLocale({ inviteeStored, inviterStored, requestLocale });

        expect(choose("de", "ja", "fr")).toBe("de");
        expect(choose(null, "ja", "fr")).toBe("ja");
        expect(choose(null, null, "fr")).toBe("fr");
        expect(choose(null, null, null)).toBe("en");
    });

    it("does the same work for the inviter's request whether or not the address has an account", async () => {
        stored.set("user-lena", "de");

        const accepted = async (to: string) => {
            jobsQueueMessages.length = 0;
            await sendOrganizationInvite({ ...invite, requestLocale: "fr", to });

            return jobsQueueMessages.map(({ body, delaySeconds }) => {
                return {
                    args: { ...body.args, to: "x" },
                    delaySeconds,
                    functionPath: body.functionPath,
                    shardKey: body.shardKey,
                };
            });
        };

        // The request only hands a job over: what it does and answers is the same for an address with an account and one without.
        expect(await accepted("lena@ex.test")).toStrictEqual(await accepted("nobody@ex.test"));
        expect(jobs("email_functions:deliverOrganizationInvite")).toHaveLength(1);
        expect(messages()).toHaveLength(0);
        expect(callOnShard).not.toHaveBeenCalled();
    });

    it("is queued by better-auth's callback with the inviter's request language and without the invited person's address deciding anything", async () => {
        const send = options.plugins?.find((plugin) => plugin.id === "organization") as unknown as {
            options: { sendInvitationEmail: (data: unknown, request?: Request) => Promise<void> };
        };

        await send.options.sendInvitationEmail(
            {
                email: "lena@ex.test",
                id: "inv-1",
                inviter: { user: { email: "dana@ex.test", id: "user-inviter", name: "Dana" } },
                organization: { name: "Acme Corp" },
                role: "member",
            },
            request({ cookie: "locale=it" }),
        );

        const [job] = jobs("email_functions:deliverOrganizationInvite");

        expect(job?.body.args).toStrictEqual({
            invitationId: "inv-1",
            inviterEmail: "dana@ex.test",
            inviterId: "user-inviter",
            inviterName: "Dana",
            organizationName: "Acme Corp",
            requestLocale: "it",
            role: "member",
            to: "lena@ex.test",
        });
    });
});
