/**
 * A sign-in page's `redirectTo` may spell the destination as a JSON string with escapes (`"\u002fsnapshot\u002f<token>"`), which the router
 * reads as the snapshot path. The page address is a credential then as much as the plain spelling is, so `before_send` must take the token
 * out of every address an event carries, in the same spellings `redirectsToSnapshot` recognises.
 */
import { posthog } from "posthog-js";
import { describe, expect, it, vi } from "vitest";

import { everythingStoredOrSent, startPostHogOn } from "@/lib/analytics/posthog-snapshot-test-kit";
import { redactPromptFromEvent } from "@/lib/analytics/redact-prompt";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

const TOKEN = "9a".repeat(32);
const ORIGIN = globalThis.location.origin;

/** Each way the destination can be written so that the router reads `/snapshot/<token>`; `\` is raw or percent-encoded, as a browser keeps it. */
const SPELLINGS = [
    `redirectTo=%22%5Cu002fsnapshot%5Cu002f${TOKEN}%22`,
    String.raw`redirectTo=%22\u002fsnapshot\u002f${TOKEN}%22`,
    `redirectTo=%22%5Cu002Fsnapshot%5Cu002F${TOKEN}%22`,
    `redirectTo=%22%5C%2Fsnapshot%5C%2F${TOKEN}%22`,
    `redirectTo=%22%5Cu002fsnapshot%5Cu002f%5Cu0039a${TOKEN.slice(2)}%22`,
    `redirectTo=%2522%255Cu002fsnapshot%255Cu002f${TOKEN}%2522`,
    `%72edirectTo=%22%5Cu002fsnapshot%5Cu002f${TOKEN}%22`,
    // The path is plain and one character of the token is a JSON escape: the token pattern stops at it.
    `redirectTo=%22%2Fsnapshot%2F${TOKEN.slice(0, 2)}%5Cu0039${TOKEN.slice(3)}%22`,
    // No backslash: a letter of the segment is percent-encoded, which the router decodes to `/snapshot/<token>` all the same.
    `redirectTo=%2F%73napshot%2F${TOKEN}`,
    `redirectTo=%2F%53NAPSHOT%2F${TOKEN}`,
    // A decoy that the token pattern does recognise, after the real destination (once-encoded, and one layer deeper): the real one must not be kept because of it.
    `redirectTo=%2F%73napshot%2F${TOKEN}%3Fnext%3D%2Fsnapshot%2Fdecoy`,
    `redirectTo=%2F%73napshot%2F${TOKEN}%3Fnext%3D%252Fsnapshot%252Fdecoy`,
    // ... and before it, with the real destination one sign-in page deeper and its segment name encoded a layer down.
    `redirectTo=%2Fauth%2Fsign-in%3Fa%3D%2Fsnapshot%2Fdecoy%26redirectTo%3D%252F%2573napshot%252F${TOKEN}`,
    // A character the router drops from an address inside the segment's name, with a plain decoy after the real destination, before it, and with the decoy's own name cut the same way.
    `redirectTo=%2Fsnap%09shot%2F${TOKEN}%3Fnext%3D%2Fsnapshot%2Fdecoy`,
    `redirectTo=%2Fsnap%0Ashot%2F${TOKEN}%3Fnext%3D%2Fsnapshot%2Fdecoy`,
    `redirectTo=%2Fsnap%0Dshot%2F${TOKEN}%3Fnext%3D%2Fsnapshot%2Fdecoy`,
    `redirectTo=%2Fauth%2Fsign-in%3Fa%3D%2Fsnapshot%2Fdecoy%26redirectTo%3D%252Fsnap%2509shot%252F${TOKEN}`,
    // The token followed by a character the router reads as part of it (a percent-encoded line feed is dropped from an address).
    `redirectTo=%2Fsnapshot%2F${TOKEN.slice(0, 40)}%0A${TOKEN.slice(40)}`,
] as const;

const eventWith = (address: string) => ({ event: "$pageview", properties: { $current_url: address, $pathname: "/auth/sign-in", $referrer: address } }) as never;

const REDACTED_THEN_THEME = /\/auth\/sign-in\?.*redacted.*&theme=dark$/u;

describe("a Unicode-escaped snapshot destination in an event's address", () => {
    it.each(SPELLINGS)("takes the token out of `$current_url` and `$referrer` for %s", (spelling) => {
        const address = `${ORIGIN}/auth/sign-in?${spelling}&theme=dark`;
        const redacted = redactPromptFromEvent(eventWith(address)) as unknown as { properties: Record<string, string> };

        expect(JSON.stringify(redacted)).not.toContain(TOKEN);
        // A token that an escape splits is not found whole: its tail must be gone too.
        expect(JSON.stringify(redacted)).not.toContain(TOKEN.slice(-20));
        expect(JSON.stringify(redacted)).not.toContain("u0039a");
        // The rest of the address stays: only the destination goes.
        expect(redacted.properties.$current_url).toMatch(REDACTED_THEN_THEME);
        expect(redacted.properties.$pathname).toBe("/auth/sign-in");
    });

    it("leaves an escaped destination that is not a snapshot link as it is", () => {
        const address = `${ORIGIN}/auth/sign-in?redirectTo=%22%5Cu002fchat%5Cu002f${TOKEN}%22&theme=dark`;
        const redacted = redactPromptFromEvent(eventWith(address)) as unknown as { properties: Record<string, string> };

        expect(redacted.properties.$current_url).toBe(address);
    });

    it("leaves the plain spelling's path in place, with the token alone replaced, as before", () => {
        const address = `${ORIGIN}/auth/sign-in?redirectTo=%2Fsnapshot%2F${TOKEN}&theme=dark`;
        const redacted = redactPromptFromEvent(eventWith(address)) as unknown as { properties: Record<string, string> };

        expect(redacted.properties.$current_url).toBe(`${ORIGIN}/auth/sign-in?redirectTo=%2Fsnapshot%2Fredacted&theme=dark`);
    });

    it("keeps the path and replaces only the tokens when every spelling of the segment is one the token pattern knows, decoy or not", () => {
        const address = `${ORIGIN}/auth/sign-in?redirectTo=%2Fsnapshot%2F${TOKEN}%3Fnext%3D%2Fsnapshot%2Fdecoy&theme=dark`;
        const redacted = redactPromptFromEvent(eventWith(address)) as unknown as { properties: Record<string, string> };

        expect(redacted.properties.$current_url).toBe(`${ORIGIN}/auth/sign-in?redirectTo=%2Fsnapshot%2Fredacted%3Fnext%3D%2Fsnapshot%2Fredacted&theme=dark`);
    });

    it.each([`${ORIGIN}/%73napshot/${TOKEN}`, `${ORIGIN}/SNAPSHOT/${TOKEN}`, `${ORIGIN}/de/%53napshot/${TOKEN}`])(
        "takes the token out of a snapshot address whose segment the router matches in another spelling: %s",
        (address) => {
            const redacted = redactPromptFromEvent(eventWith(address)) as unknown as { properties: Record<string, string> };

            expect(JSON.stringify(redacted)).not.toContain(TOKEN);
        },
    );

    it("leaves a destination that is not a snapshot link in place, keeping its own path and token", () => {
        const address = `${ORIGIN}/auth/sign-in?redirectTo=%2Fchat%2F${TOKEN}&theme=dark`;
        const redacted = redactPromptFromEvent(eventWith(address)) as unknown as { properties: Record<string, string> };

        expect(redacted.properties.$current_url).toBe(address);
    });

    it("keeps the token out of the page view, the referrer and everything PostHog stores or sends from such a sign-in page", async () => {
        const started = startPostHogOn(`/auth/sign-in?redirectTo=%22%5Cu002fsnapshot%5Cu002f${TOKEN}%22`, {
            referrer: `${ORIGIN}/auth/sign-in?redirectTo=%22%5Cu002fsnapshot%5Cu002f${TOKEN}%22`,
        });

        posthog.capture("$pageview");
        posthog.capture("$pageleave");
        await vi.waitFor(() => {
            expect(started.events.length).toBeGreaterThanOrEqual(2);
        });

        expect(everythingStoredOrSent(started)).not.toContain(TOKEN);
        expect(started.events.some((event) => (event.properties.$current_url as string | undefined)?.includes("redirectTo=redacted"))).toBe(true);
    });
});
