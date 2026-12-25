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
the rule, the refused screen says so, and leaving the organization is always possible from it.

## Why credentials are judged by the account

Nobody types a code into a script. An API key or a paired computer works while the account behind it could pass the rule: two-factor on, a passkey, or a
link to the installation's identity provider. New ones can only be made from a sign-in that passes, because the routes that make them are closed to one that does not.

## The step-up

`/two-factor/verify-totp` with a session cookie confirms a code without a challenge, and better-auth neither counts nor locks there. Someone with a stolen
magic link could guess codes against it. The guard counts the attempt before the code is checked (so parallel guesses cannot share one count), locks after ten for 15
minutes on the same row better-auth's own lockout uses, and clears the count on success.

## Accounts without a password

An organization can require two-factor of someone who only ever used Google or a magic link, so `twoFactor({ allowPasswordless: true })` lets them set it up. What the
password would have proved is asked another way: a sign-in within 15 minutes to turn it on, a confirmed code in this session to turn it off or read new backup codes.
