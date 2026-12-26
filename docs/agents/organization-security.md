# Organization security — reasoning

The rules are in [backend/lunora/organization-security/AGENTS.md](../../backend/lunora/organization-security/AGENTS.md).

## Why the check is in the Worker

A check in the procedure builders would miss `liteAuthQuery`, the bare `query` builder, HTTP routes and the public API. The Worker resolves the
caller once for all of them, so it is the one place that cannot be forgotten. better-auth answers `/api/auth/*` before that point, and a paired
computer signs its posts instead of signing in, so those two have a door of their own that asks the same reader.

Before this, a bearer token was checked against the signing keys only. A session that was signed out or revoked kept working for the rest of its 15
minutes. The reader needs the session row for the rules anyway, so it now also ends that.

## Why the whole account

Membership grants nothing by itself, and a chat of an organization lives on its author's shard among that person's other chats. A rule that held only
while the organization is active would be passed by switching to the personal space and opening the same chat. So a member's whole account is held to
the rule, the refused screen says so, and leaving the organization is possible from it. When it is refused for its address, only with a second factor
proved in the last 15 minutes, and not at all for its age: whoever holds a stolen sign-in would leave first and then read the chats. The person can sign in again, connect to the network,
or ask an owner to remove them.

## Why credentials are judged by the account

Nobody types a code into a script. An API key or a paired computer works while the account behind it could pass the rule: two-factor on, a passkey, or a
link to the installation's identity provider. New ones can only be made from a sign-in that passes, because the routes that make them are closed to one that does not.

## The step-up

`/two-factor/verify-totp` with a session cookie confirms a code without a challenge, and better-auth neither counts nor locks there. Someone with a stolen
magic link could guess codes against it. The guard counts the attempt before the code is checked (so parallel guesses cannot share one count), locks after ten for 15
minutes on the same row better-auth's own lockout uses, and clears the count on success.

## How the address is known

Cloudflare writes the caller's address in `cf-connecting-ip`, and a browser, a phone, a computer and an API client call the backend directly. Two of our Workers stand in
between: the web Worker (the `/api/auth/*` proxy, server-side rendering) and the LLM gateway (starting a chat). For the backend their requests come from the Worker: in another
zone from `2a06:98c0:3600::103`, the same address for every Worker of every customer, and in the same zone from whatever `x-real-ip` says, which a browser can send. So both sign
the address they were called from, for one method and path and one minute, and drop what the caller claimed. The key is derived from `LLM_GATEWAY_SIGNING_SECRET`; the web Worker is
bound the derived key only, because it renders pages and should not hold the gateway's secret.

A header that does not verify answers "unknown", not the Worker's own address. A shared Worker address in a list would let in the whole of Cloudflare, so `canonicalRange` refuses
a range that holds it, as it refuses private ranges: nobody ever comes from one, and the list would shut everyone out.

What the rule does not reach: a reply that is already streaming, a live view that is open (it signs in again within 15 minutes), a coding agent's gateway token (8 hours, model calls only), messages
from a connected messenger (they come from the platform's servers), and work that runs by itself.

## Why the owner's way back in is an hour

A wrong list, or an office whose provider changed its address, would shut the owner out of the one screen that corrects it. A second factor within the last hour lets an owner in
from anywhere, so a list is saved only by an owner who has one. An owner who loses it later needs an administrator of the installation (`resetOrganizationSecurity`). Setting two-factor up is
closed from outside, its last step too, or a stolen password would open this door.

## Accounts without a password

An organization can require two-factor of someone who only ever used Google or a magic link, so `twoFactor({ allowPasswordless: true })` lets them set it up. What the
password would have proved is asked another way: a sign-in within 15 minutes to turn it on, a confirmed code in this session to turn it off or read new backup codes.

## Single sign-on: what the identity provider is trusted with

An identity provider asserts whatever address its administrator types. Better Auth's plugin lets any organization admin register one for any domain and joins people by
that domain, so its management routes are not served. Ours take the domains from the organization's proved list and nothing else from the caller.

Whoever controls a domain's DNS can in the end receive its mail and use a magic link. The one who runs the identity provider is not always that person, and no mail tells the account's holder. So an
account that was there before opens only for a member, which its holder became by accepting: an invitation an owner sent alone opens nothing. It is judged where the rows are written, not in the callback,
so a route the plugin adds later is held to it as well.

The issuer's endpoints are looked up once, while connecting, and stored. The plugin accepts only issuers the operator listed as trusted origins, which cannot work for owners' own
providers, so `discover` runs its lookup with another test: https and a public host for every address the document names. The plugin tests the host again before each request.

## Why `sso` falls back to a second factor

A rule nobody can pass locks an organization out. A provider that was removed, a domain that was taken back and a contractor with another address all end there, so each is asked for the
next strongest thing instead of being refused for good: what `strong` asks, a second factor or the installation's own single sign-on. Owners keep the second factor as a way in while the provider works, too: an outage or a wrong certificate would otherwise shut
out the only people who can fix it.

## Why provisioning creates no accounts

A directory that could create a Neore account for any address of its domain could also bind an existing personal account to the organization, and with it to the organization's sign-in
rules. So a listed person only MAY join: the account and the membership begin with their own sign-in. Closing works the other way: it takes hold of an account only once that
account was a member, which its holder decided.

`@better-auth/scim` refuses a database without transactions, which D1 is, and creates users directly. The routes here are ours; `scim-patch` applies a PATCH and `scim2-parse-filter` reads filters.

## Why a closed account is refused by a row

Sessions, keys and computers live in three places (D1, and the person's own shard), and ending them takes several jobs. The access check reads the directory's row on every request, so
the account is refused within the reader's memory (10 seconds) of the row being written, whatever the jobs have done by then, and a sign-in made afterwards is refused as well.
