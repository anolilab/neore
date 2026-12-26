# Changelog

## 0.1.0

<sub>2026-12-26</sub>

- perf(test): cap one local test run's workers to what the computer has free (#1943)
- fix(tasks): tell the owner when a repeating task cannot start, and pause it (#1876)
- fix(acp): never accept an agent's plan with an option that bypasses permissions (#1820)
- feat(tasks): repeat a set time after the last run ends (#1808)
- feat(tasks): let a recurring task look first and skip the model when nothing is new (#1785)
- fix(ai): take the Gemini keys Google AI Studio issues now (#1757)
- feat(tasks): warm compaction, and durable workflows with agents, questions and triggers (#1575)
- feat(tasks): let a task limit the tools, files and skills its runs use (#1567)
- feat(tasks): read a schedule in a time zone, and let it follow the person's own (#1520)
- feat(auth): organization telemetry switch, run analytics and opt-in chat retention (#1497)
- feat(cli): give neore code a full-screen view (#1707)
- feat(cli): show usage, cost and today's limits with neore usage (#1518)
- fix(auth): remove the organization policy's daily brief setting (#1596)
- feat(auth): organization policy screen, revision-checked saves, `neore policy show` and `check` (#1504)
- feat(device-core): Neore's own coding agent on a paired computer (the whole host-agent stack) (#1390)
- feat(cli): add --fresh to start a thread send on a cleared context (#1452)
- feat(cli): send a reasoning effort with `thread start` and `thread send` (#1022)
- fix(auth): CLI sign-in refuses without a terminal and URL; withdraws a key when the follow-up count fails (#652)
- feat(cli): sign in by device code with neore login --device (#646)
- feat(cli): thread start and thread send, with a blocking --wait and exit codes (#512)
- chore(lint): format with oxfmt from the root, gate on an ESLint-aligned oxlint (#576)
- chore(tooling): type-check affected projects in the pre-push hook with a fast compiler (#568)
- feat: combine the open UI and coding-agent PRs, with their review threads fixed (#426)
- feat(chat): steer a running reply (#321)
- ci: fix startup failures, gate merges on lint and tests, cover Rust, add a full test run (#237)
- fix: cost guards for triggers, sweeps, render retries, rate limits and presence (#233)
