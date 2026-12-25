# DESKTOP: INFERENCE SERVERS ON THE NETWORK

Reference for `apps/desktop/src/inference/`; the rules are in `apps/desktop/AGENTS.md`.

## Why the desktop

The backend must never call an address a person typed (SSRF, and it could not reach a LAN anyway). The page may call loopback
only: its CSP allows `localhost` and `127.0.0.1`, and widening it would open the LAN to every script on the page. So the desktop's
main process is the one that connects, and the page reaches it through a loopback door.

## Parts

| File | Holds |
| --- | --- |
| `address.ts` | What counts as a private address, and `lanLookup`, which checks a NAME at every connection. |
| `client.ts` | One connection per request, no redirects. `UnreachableError` means no byte was sent. |
| `probe.ts`, `metrics.ts` | Models, context windows, load, cache. Each server's own routes, all optional. |
| `find.ts` | The search: this computer's /24 networks, usual ports, no key, after a native question. |
| `registry.ts` | The list, the keys (sealed by `vault.ts`), the switches. The file is `<userData>/inference-servers.json`. |
| `queue.ts` | The line for one server. |
| `router.ts` | Sends a prompt: line, fallback, waiting for a server that is down. |
| `door.ts` | The loopback listener. |
| `links.ts` | Which coding agent uses which server, the agents' door, and what a session knows of its server. |
| `agent-launch.ts` | How each agent is told at launch. |
| `log.ts`, `usage.ts` | Figures and failure causes of the last 500 requests, never any text. |
| `host.ts` | Puts these together for `device/index.ts`. |

## Decisions

- **A door has no key.** A coding agent must hold no Neore credential (agent host rules), and a browser page cannot keep one. What
  keeps strangers out is the `Host` and `Origin` check: a page of another site sends its own origin, a rebinding page its own host,
  and an agent's door refuses any origin. Another program of the same account can still connect. The window says so.
- **When a request may be sent again.** Only when no connection was made, or the server answered 503 (llama.cpp while it loads a
  model). Anything later may have run the prompt. A 503 waits for the same server: it is up, and the fallback is for one that is down.
- **A server's name is public to the account.** It is saved with the endpoint, so a server without one is "Model server 1", never its
  address. For the same reason no error text of Node reaches the page: it holds addresses.
- **The wait is told inside the stream** (`{"neoreWait": …}`), to Neore's page only. By then the status is 200, so a later refusal
  is an `error` event with the app's `cause`. An agent gets the server's own status, and a broken answer breaks its connection.
- **Limits.** What the person set, else llama.cpp's slot count, else 16 for vLLM, else 1. A server queues on its own past its limit,
  first come first served, which is what the line here replaces.
- **Cache figures.** llama.cpp's `prompt_tokens_total` leaves cached tokens out (measured on b13699), so the rate divides by both.
- **The search is a /24 at most**, whatever the real netmask: 254 addresses take seconds, a /16 would not.
- **The chat door's port is kept.** Endpoints saved in the account carry it. When another program took it, the page swaps the port in
  (`apps/web/.../network-servers.ts`), because the path names the server. A send never uses the saved address:
  the program that took the port would get the chat.

## Coding agents (`links.ts`)

- **A linked turn never reaches a cloud model.** Everything below follows from it: a link that cannot be honoured stops the start (also when its
  server was removed: the link stays, so the agent does not go back to its own account unnoticed), and a removed server ends a running
  session's turns. The ways back are the person's own: unlink the agent, or turn off one of the two switches, which the window says.
- **Told at launch, never in the agent's files.** Codex takes `CODEX_CONFIG` and `MODEL_PROVIDER`, OpenCode `OPENCODE_CONFIG_CONTENT`,
  Pi (through `pi-acp`) `PI_ACP_PI_COMMAND`, a small script that adds an extension. Checked with codex-acp 2.18.0, OpenCode 2.6.7 and
  pi-acp 0.0.36 with Pi 1.11.0, each with a stub cloud set as its default: linked, the stub got no request; unlinked, it got every one.
- **Pi needs a guard of its own.** It lists the models of every account it knows, and picking one works. The extension sets the linked
  model back and gives every other provider a closed port as its address. Throwing in Pi's `before_provider_request` does not stop a
  request, Pi reports the error and sends it. In OpenCode `enabled_providers` does the job; in Codex a model's name does not change
  its provider.
- **The door names the model.** Codex asks for a model of OpenAI's to title a chat, whatever its settings say. The door replaces the
  name; the server refuses the format of that one request and Codex keeps its own title.
- **424 instead of a 5xx.** The agents send again after a 5xx, three to thirteen times in the measurement. The wait in the router was
  the retry, and a request that broke off may have run. After such a failure the door refuses the rest of the turn.
- **Empty comments while it is silent.** The agents' clients give up after some minutes without a byte; a streamed request gets
  `: waiting` every 20 seconds until the server answers.
- **The prompt is held in the session** (`AgentSession.awaitLinkedServer`), so an agent whose server is down never hears it and a Stop
  has nothing to cancel in the agent.
- **What leaves this computer**: the event `linked_server { waiting }`. The reply keeps `linkedServer: true`.
