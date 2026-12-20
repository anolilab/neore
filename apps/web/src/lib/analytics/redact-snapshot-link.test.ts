/**
 * A snapshot link's token is a bearer credential, so every address an event carries must lose it, in every spelling the router reads as the
 * link: the page's own path, an autocaptured href and a sign-in page's `redirectTo`. The spellings are the table in
 * `lib/snapshot-link-test-kit.ts`, the same one the path matcher, the referrer policy and PostHog's start-up options are held to. What the
 * redaction does to each is pinned exactly: the path stays and the token alone goes, or the whole value goes.
 */
import type { CaptureResult } from "posthog-js";
import { describe, expect, it } from "vitest";

import { redactPromptFromEvent } from "@/lib/analytics/redact-prompt";
import { DESTINATIONS, PATHS, redactedPathOf, redactedValueOf, searchOf, TOKEN } from "@/lib/snapshot-link-test-kit";

const ORIGIN = "https://app.test";

const pageView = (properties: Record<string, unknown>): CaptureResult => ({ event: "$pageview", properties, uuid: "event" }) as CaptureResult;

const propertiesOf = (event: CaptureResult | null): Record<string, string> => (event?.properties ?? {}) as Record<string, string>;

describe("the redaction of a destination spelling", () => {
    it.each(DESTINATIONS)("keeps the rest of the address and treats the destination as the table says: $name", (spelling) => {
        const address = `${ORIGIN}/auth/sign-in${searchOf(spelling, TOKEN)}&theme=dark`;
        const redacted = redactPromptFromEvent(pageView({ $current_url: address, $pathname: "/auth/sign-in", $referrer: address }));
        const key = spelling.key ?? "redirectTo";
        const expected = `${ORIGIN}/auth/sign-in?${key}=${redactedValueOf(spelling, TOKEN)}&theme=dark`;

        expect(propertiesOf(redacted).$current_url).toBe(expected);
        expect(propertiesOf(redacted).$referrer).toBe(expected);
        expect(propertiesOf(redacted).$pathname).toBe("/auth/sign-in");

        if (spelling.snapshot) {
            // A token that an escape splits is not found whole: its tail must be gone too.
            const secrets = spelling.secrets ? spelling.secrets(TOKEN) : [TOKEN, TOKEN.slice(-20)];

            for (const secret of secrets) {
                expect(JSON.stringify(redacted), secret).not.toContain(secret);
            }
        }
    });

    it("leaves what it has redacted as it is when it redacts it again", () => {
        for (const spelling of DESTINATIONS) {
            const once = redactPromptFromEvent(pageView({ $current_url: `${ORIGIN}/auth/sign-in${searchOf(spelling, TOKEN)}&x=1` }));

            expect(redactPromptFromEvent(once), spelling.name).toStrictEqual(once);
        }
    });
});

// The two `unreachable` rows are the only spellings left out: a raw backslash before the segment is a known gap (see `PathSpelling` in the kit).
describe("the redaction of a path spelling", () => {
    it.todo('takes the token out of a raw autocaptured href that writes a backslash before the segment (`a:href="/de/\\snapshot/<token>"`)');

    it.each(PATHS.filter((spelling) => spelling.redaction !== "unreachable"))(
        "takes the token out of the page, its pathname and an autocaptured href: $name",
        (spelling) => {
            const path = spelling.path(TOKEN);
            const expected = redactedPathOf(spelling, TOKEN);
            const redacted = redactPromptFromEvent(
                pageView({ $current_url: `${ORIGIN}${path}`, $elements_chain: `a:href="${path}"nth-child="1"`, $pathname: path }),
            );

            expect(propertiesOf(redacted).$current_url).toBe(`${ORIGIN}${expected}`);
            expect(propertiesOf(redacted).$elements_chain).toBe(`a:href="${expected}"nth-child="1"`);
            expect(propertiesOf(redacted).$pathname).toBe(expected);

            if (spelling.snapshot) {
                expect(JSON.stringify(redacted)).not.toContain(TOKEN);
            }
        },
    );
});
