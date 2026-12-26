# @neore/client-address

How the backend learns the IP address a request came from when one of our own Workers stands in between.

A browser that calls the backend directly shows its address in `cf-connecting-ip`, which Cloudflare writes. The web Worker (the `/api/auth/*`
proxy and server-side rendering) and the LLM gateway call the backend in the browser's place, and there `cf-connecting-ip` names the Worker, or
whatever the forwarded request claimed. Those two add a header with the address **they** were called from, signed for that one request.

- `clientAddressKey(secret)`: the signing key, derived from the secret the backend and the gateway share (`LLM_GATEWAY_SIGNING_SECRET`). The web
  Worker holds only the key (`CLIENT_ADDRESS_KEY`), never the secret.
- `withClientAddress(headers, …)`: what a Worker in between puts on its request, whatever the caller had sent under these names.
- `readClientAddress(request, …)`: the address, or `null` when it cannot be known. `null` never passes a rule about addresses.

No dependency, and no platform API beyond Web Crypto. Who asks for it: `backend/lunora/organization-security/AGENTS.md`.
