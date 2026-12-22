# The gateway token of a web-started session (desktop, plan 046 S5b)

The rules are summarized in `apps/desktop/AGENTS.md`; this is the detail and the reasoning. The code is `apps/desktop/src/acp/gateway-token.ts` (the requests,
`GatewayTokens`, `GatewayStart`), with `AcpManager` (`manager.ts`) holding one field (`gateway`) and four calls: `forStart` at a start, `release` when a session
ends or its start fails, `releaseAll` at quit and `endGatewaySessions` when the pairing is going. The backend's half is `docs/agents/backend-acp.md`, "Gateway
tokens for host sessions"; the core's is `docs/agents/device-core.md`, "The gateway route".

A web-started session of Neore's own agent can use the gateway as its model route. The person asks with `NEORE_MODEL_ROUTE=gateway` (a variable of the agent);
the core reports it as `SpawnPlan.gatewayRoute`, the one thing the desktop can learn of it.

- **Ask.** `startSession` takes the backend's folder id from the `acp_start` command (`requested-start.ts`; the field is required). With that and a gateway in
  the manager's options, a first plan made WITHOUT a token that says `gatewayRoute` leads to one signed `POST /hosts/gateway-token` (a `turn`-domain payload
  through `signTurn`, so a server's requests are signed as that server). The answer is read for `{ token }` of the gateway's shape and nothing else. The second
  plan carries the token and the address; the core puts the token on the first stdin line and in `secrets`. A prompt typed on the computer, a personal thread
  and a person who did not choose the route ask for nothing, and a start with no ask is handed the core's own promise (timing the same as before).
- **Fresh `mintId`, one attempt.** The backend claims a `mintId` once and answers `replayed` for ever to a second use, so every mint makes a new one and
  nothing retries. `planUntilCurrent` may make the plan again when approvals change; the token already given is reused and nothing asks twice. A token held when
  the plan is made again and the route is no longer chosen (the core refuses it, or a server's plan says `gatewayRoute: false`) is given back and the start goes
  on without it, never fails for it. A later start (also a restart of the same session id) asks again; the backend revokes the earlier row in the same mutation.
- **No token is not an error, and it is said.** A refusal, an outage, a timeout (8 s, inside the `acp_start` claim), an answer of another shape, a pairing that is
  gone: the session starts on the person's own keys, the desktop logs only a fixed reason word, and the first reply of the session starts with
  `GATEWAY_NOTICE` ("This session is not using your organization's model route and runs on your own keys."), once, through the path the agent's own text takes
  (`AgentSession`'s `notice`), so the window and the backend show it alike. The backend's reason is not in it. A route the person unset, or no route chosen, says
  nothing. The agent itself also prints its neutral line on stderr when the route was asked for and no token came; the desktop never shows stderr for a normal start.
- **A mint whose answer is lost.** A timeout, a connection that fails after the request went out, a 5xx and a body that is not a token are `unknown`: the backend
  may have recorded the row and be holding the member's balance for a token nobody has. A revoke follows 15 s later, and the one owed at the session's end covers a
  mint that finishes after it. A refusal, a 429, a 502 (the backend gave the row up itself) and a request never signed are `none`: nothing to give back.
- **Revokes are owed until the backend answers.** The sessions a token was asked for are written to `acp-gateway-owed.json` (a server's: `acp-gateway-owed-<deviceId>.json`)
  in the app's data folder BEFORE the mint is sent: session ids and times, never a token, written like the poster's state file (a temporary file, then a rename,
  mode 0600, writes in order). An entry goes only when the backend has answered the revoke (200, or a final 400, 403 or 404); a network failure, a 401, a 429 or a
  5xx leaves it and the revoke is sent again after 30 s, 2 min, then every 10 min, until the token's own lifetime (8 h) has passed. Quit does not wait on the network:
  `releaseAll` sends the revokes and the process may be gone before they are answered, which is why the next launch reads the file and sends what is in it, as soon as
  the computer is paired (`kick`, at the pairing). A server's file is read when that server's runtime is first made, not at launch.
- **Respawn.** Nothing respawns a process under one session id: a resume or a fork is a new `acp_start` with a new session id, and a redelivered `acp_start` is answered
  from the receipt log. So a start never reuses a token (the plan's "reuse while held in memory" has no case here); the backend's own re-mint rule covers a restart.
- **Where the token goes.** A computer: `spawnPlanWith` hands it to `acpSpawnPlanAsync`; its plan's `secrets` and `secretsLine` hold it. A server: the plan holds
  nothing, so the spawner's third argument goes to `hostAgentStart` and `remote-process.ts` builds its mask from the plan and the token inside its own closure
  (`longestSecret`, so `secrets` count there too; before this the server mask read `env` only). It is never in the environment, a log, a record, a window text or a
  plan anything else reads.
- **Revoke triggers** (`POST /hosts/gateway-token/revoke`, sent whenever a token was asked for): the session's `ended` lifecycle, which every way a session ends reaches
  (a stop, a crash, `closeFirstParty` on a settings change, `closeAgent` on a sign-out, `closeUnapproved`, a server's removal, which ends sessions first); a start that
  fails before a session exists; `killAll` at quit; and **the pairing going**. An unpair in the local window (`settingsUpdate` with `unpair`) and a pairing to another
  account (`pairAndOpenSessions`, a different device id) call `endGatewaySessions` first, while the core can still sign: the sessions a token was asked for end and their
  revokes are sent and waited for (5 s at most). Sessions on the person's own keys and other agents' keep running. A pairing of the same device changes nothing.
- **Address.** `NEORE_GATEWAY_URL` at build time (`scripts/build.mjs`, `site.ts#gatewayOrigin`), the repository variable `DESKTOP_GATEWAY_URL` for a release. https
  unless it points at this machine; empty means no route; the core checks it again. Read once in `registerDeviceIpc`.
- **Two audit lines per start.** The core audits "started" for every plan it makes, and a start on the route makes two (the first says the route was chosen, the second
  carries the token). Not changed: skipping the second would be a change in the core's `acp_spawn_plan_with`, outside this slice's paths.
