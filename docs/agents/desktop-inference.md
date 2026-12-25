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
