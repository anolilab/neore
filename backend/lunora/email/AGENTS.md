# EMAIL — AGENT NOTES

Every mail the backend sends: React templates in `templates/`, rendered at the call site and delivered from the jobs queue (`mailer.ts`).

## Add a template

1. `templates/<name>.tsx`: export `copy: Dictionary<Words>` (all nine languages, so a missing language or key is a type error), `subject(locale, …)`, and a default component taking `locale`. Wrap it in `BaseEmail` (`locale`, `previewText`, `title`) with `EmailText`, `EmailAction`, `EmailQuiet`.
2. Add a sender to `functions.ts`: `queueEmail({ react: createElement(Template, { locale, … }), subject: subject(locale, …), to })`.
3. Add one entry to `templates/email-cases.ts`, run `UPDATE_EMAIL_FIXTURES=1 pnpm vitest run lunora/email/templates`, and commit the two new fixtures. The language tests walk that list.

## Whose language

- A mail that answers a request of the reader (verify, code, sign-in link, reset): `requestLocaleOf(request)` — the web app's `locale` cookie, else `Accept-Language`, else English. Both are untrusted: only the primary subtag, checked against the nine (`de-AT` is `de`, `pt-BR` is `pt`, `zh-TW` is `zh`). The web proxy forwards both headers (`apps/web/src/lib/auth/lunora-auth-start.ts`); no client sets its own.
- A mail with no request behind it (task finished, export, domain proof, Team has ended): `userSettings.appLanguage`, read on the person's own shard (`language.ts#appLanguageOf`), English when none.
- The mail about a two-factor change: the stored language first, then the request's. It warns about whoever made the change, and they chose the language of the request.
- The invitation: the invited person's stored language if the address has an account, else the inviter's stored language, else their request's, else English. It is chosen in a job (`deliverOrganizationInvite`), so the inviter's request does the same work and gives the same answer whether or not the address has an account.
- The deletion confirmation: `gdprRequests.userLanguage` (and the workflow's copy), written when the person asked, because the settings are erased before the mail goes out.
- `userSettings.language` is the language of the AI's replies and is never read here. A name, title or address a person wrote is inserted as text (`fill`) and never decides the language.

## Frame and dark mode

- The logo is `apps/web/public/images/email-mark.png`, served from `SITE_URL`; the word beside it is real text and `alt` is empty. No other remote content.
- Colours live once, in `templates/components/styles.ts#palette`. The inline style is the light set; `dark-mode.ts` writes the dark set as `!important` rules over the `em-*` classes, for `prefers-color-scheme` and the Outlook `[data-ogsc]` / `[data-ogsb]` selectors. A new coloured element takes a class from `classes` and a pair in `dark-mode.test.ts`.
- The primitives in `templates/components/primitives/` are a port: extend them through props only.
