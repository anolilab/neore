# Consent Management

Cookie and analytics consent for the web app, on c15t 3.

## Live setup

- The consent code loads after the page. `src/routes/__root.tsx` mounts `consent-host.tsx`, which imports `consent-island.tsx`
  once the page has appeared: c15t's `ConsentProvider` and `ConsentBanner`, `PostHogConsentSync`, `MeasurementConsentRecord`
  and our `consent-dialog.tsx`. It sits beside the app, not around it, and renders nothing on the server.
- **Only the island may import `@c15t/*`.** An import from eagerly loaded code puts about 87 KiB gzip back on the first load,
  which `scripts/check-web-bundle.ts` fails.
- What stands outside and needs consent asks through `consent-requests.ts`: the settings "Manage consent preferences"
  button requests the dialog, and the request waits until the code has arrived and the policy is there. Without a policy (a
  consent backend that cannot be reached) there is no dialog, and the button says so.
- Mode:
    - `local()` (the default): the policy is resolved in the browser, with no geolocation, so every visitor counts as
      an unknown location and is asked to opt in.
    - `hosted({ backendURL })`: used when `VITE_C15T_MODE=c15t`. It needs `VITE_C15T_BACKEND_URL`; env validation
      (`src/lib/env.ts`) refuses the mode without it.
- The stock components render their own styles, so `styles.css` does not import c15t's stylesheet.
- The desktop shell's offline start precaches the island (`scripts/sw-app-shell.mjs`).
- The two pages that replace the app after a crash (the root route's error page and the global error fallback) mount a
  `headless` host: the app that would have loaded the code is gone, and PostHog does not start without the choice.
- A consent library that throws while rendering takes only itself down (`consent-host.tsx`), as a chunk that cannot load, and
  is tried once more at each press of the settings button and each return online.

## When PostHog learns the choice

- **PostHog does not start before the choice is known** (`whenMeasurementConsentSettled` in `lib/analytics/measurement-consent.ts`).
  It keeps a consent of its own and acts on it from `init` on. Events and errors wait in memory meanwhile.
- c15t answers "not granted" for everyone until it has read the stored choice and resolved the policy.
  `PostHogConsentSync` (`src/providers/posthog-consent-sync.tsx`) forwards none of that: forwarded, it would drop what was
  queued and opt out a visitor who accepted. After the first answer it follows every change, withdrawal included, also one
  another tab stored.
- With a consent backend the policy takes a request. A stored choice speaks for itself meanwhile (a live Global Privacy
  Control signal still restricts a stored yes); the backend's answer then applies. So PostHog runs on a stored yes for the
  length of that request even if the backend then asks again. A visitor with no stored choice waits for the backend, at most
  `SETTLE_WAIT_MS`, and is then treated as having refused.
- If the island cannot be loaded, PostHog starts as for a visitor who has not agreed: cookieless, with its flags. It keeps that
  refusal under a key of its own and everything else in memory (`UNREAD_CHOICE_OPTIONS` in `analytics-provider.tsx`), so the
  consent and identity it stored for a visitor who accepted are neither acted on nor overwritten. The client there only
  reaches its memory, so the app removes what is stored itself (`setStoredStateOutOfReach` in `posthog-client.ts`): the identity
  at a sign-out or the end of the session, and at a withdrawal once the island has arrived, which also turns the stored yes into
  a refusal. The island is loaded again
  when the window is back online, or when the settings button is pressed; should it arrive, its answer applies to that page,
  which keeps its one-page identity until the next load.

### Upgrading from c15t 2

c15t 3 reads the same `c15t` cookie and storage key. A stored v2 grant was given under v2's offline policy, which
v3 treats as changed, so a returning visitor who accepted is asked once more. A stored rejection is kept.

## `show-banner.ts` (not wired in)

A server-side helper from the earlier setup, kept for a hosted or server-rendered banner. Nothing imports it today.
It reads the visitor's country from hosting headers (`cf-ipcountry`, `x-vercel-ip-country`, `x-amz-cf-ipcountry`,
`x-country-code`, and the region headers), maps it to a jurisdiction (GDPR for the EU, EEA and UK; PIPEDA, LGPD,
the Swiss and Australian acts, APPI, PIPA), and picks the banner language from `accept-language` with
`@c15t/translations`. Without location headers (local development) it falls back to English and the `NONE`
jurisdiction.
