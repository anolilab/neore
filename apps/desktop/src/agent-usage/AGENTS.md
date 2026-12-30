# USE OF THE CODING AGENTS: WHAT THE DESKTOP SENDS — RULES

While the person has it switched on in the device window, this folder tells their account what the agents ticked there used on this computer. Reasons:
[docs/agents/agent-usage.md](../../../../docs/agents/agent-usage.md). The backend's half is the contract: `backend/lunora/agent-usage/AGENTS.md`.

- **The consent is the core's** (`engine/agent_usage.rs`), changed only by `settingsUpdate` from the device window. Never add another way in: no channel for the site, no signed call, no deep link,
  no import. The site may only *read* the numbers of the window that goes on (`window.ts`, asked without a parameter, read at most every 50 seconds). Nothing here keeps a copy of the switch: ask `agentUsageStatus`, and ask it again after every wait (`assertWanted`).
- **Each source is told of on its own** (`sources.ts`): its tick, days (`progress.ts`, a file each), waits, posts and deletion. Never put two into one post or one reading: a backend that does not know the newest agent would refuse the others with it. Only posts about Claude Code and Codex go without
  `agents`.
- **A deletion waits for no reading**: it has a lane of its own beside the reports (`lane.ts`). `sender.ts` keeps the lanes, the deletions and the signed post, one at a time; `source-report.ts` tells of one source.
- **The core words the rows.** Pass them on unread. No text, path or id goes into a post, a log line or an error: a fixed word or a status only.
- **An owed deletion** is asked for at every start and after each failure until `cleared: true` or the proven removal, for earlier pairings too. No other answer ends it, and only the core gives it up (30 days of bare 401s, or 400 days: tell it of each failure with `agentUsageUnsettled`). A change of the switch does not
  abort it, and no day is told of the same computer before it.
- **Never send an old day again** (`progress.ts`): the agents delete their logs, so it would replace right numbers with lower ones. Only today, yesterday, days never told of, and the last 14 after a `time_zone`.
- No price list, no reading: every model would be `other`.
- The session ids (`session-ids.ts`) are kept whether or not the switch is on, on this computer only. A new way to open a session goes through `AcpManager`, which lists it (`onAgentSession`).
- After a change of `sender.ts`, run the tests with the built addon too (`addon.test.ts`). Never switch it on against the real backend in a test, and put no number of a real log anywhere.
