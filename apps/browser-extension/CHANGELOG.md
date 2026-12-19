# Changelog

## 0.1.0

<sub>2026-12-19</sub>

- feat(chat): mask the person's sensitive terms before a model reads them (#1223)
- docs(extension): list the Chrome Web Store id before the first store release (#906)
- fix(extension): open panels finish a sign-out whose panel closed mid-way (#899)
- fix(extension): sign-out ends within a timeout and a failed one never signs back in (#893)
- feat(browser-extension): the Chrome extension signs in with its own app grant, so its sends are told apart from the web app's (#871)
- ci(test): split unit tests into three shards balanced by recorded time (#860)
- perf(chat): leave large tool outputs out of the thread page (#666)
- feat(chat): choose a permission mode for each cloud thread (#641)
- chore(lint): format with oxfmt from the root, gate on an ESLint-aligned oxlint (#576)
- chore(tooling): type-check affected projects in the pre-push hook with a fast compiler (#568)
- docs: split the root AGENTS.md into scoped files next to the code (#541)
- docs: drop the private plans repository path from comments and docs (#489)
- chore: move the plans to the private plans repo (#488)
- docs(plans): move engineering plans to plans/ and add agent-host plans (#359)
- feat(chat): preview JSON Lines and Mermaid attachments (#337)
- feat(desktop): Electron shell, thread windows and offline screen (#296)
- feat(chat): steer a running reply (#321)
- chore(deps): move default catalog entries into named catalogs
- feat(model-picker): sort, exact prices, nicknames, favorite order, open shortcut (#288)
- feat: workflow undo/redo, stored workflow images, and audit fixes (#279)
- ci: fix startup failures, gate merges on lint and tests, cover Rust, add a full test run (#237)
- fix: cost guards for triggers, sweeps, render retries, rate limits and presence (#233)
- chore(lint): disable jsdoc/text-escaping in the remaining project configs (#232)
