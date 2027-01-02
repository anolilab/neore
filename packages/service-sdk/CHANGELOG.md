# Changelog

## 0.1.0

<sub>2027-01-02</sub>

- fix(usage): cut the days of the usage chart in the person's own time zone (#2166)
- feat(gateway): say how many tokens came from the cache, and what a call cost (#2161)
- fix(browser): hold every page the agent's browser opens to its rules (#1877)
- fix(document-parser): keep document text out of the logs and bound decoded text (#1680)
- fix(document-parser): refuse documents over 600 pages before parsing, and correct the limits in the docs (#1647)
- fix(document-parser): answer 415 and 422 instead of 500, return warnings, read Latin-1 and UTF-16 text (#1603)
- feat(browser): a still frame of the thread's browser, and a claim that never takes over another view (#983)
- feat(chat): a browser click that pays asks first, in every mode (#888)
- feat(browser): sign in with a saved login in one renderer call, never returning the password (#876)
- chore(lint): format with oxfmt from the root, gate on an ESLint-aligned oxlint (#576)
- chore(tooling): type-check affected projects in the pre-push hook with a fast compiler (#568)
- docs: split the root AGENTS.md into scoped files next to the code (#541)
- feat(chat): let a thread route each send to a model chosen per request (#497)
- fix(build): restore the packages' dist from the build cache (#450)
- docs: add READMEs for the shared packages and the backend (#416)
- feat: knowledge headings/pages/rerank, gateway tool-call fixes, /v1/responses, caps, GenAI spans, canvas a11y, Neore re-import (#285)
- fix: cost guards for triggers, sweeps, render retries, rate limits and presence (#233)
