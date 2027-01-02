# CONNECTORS — REFERENCE

Reasons, history and detail of the rules in the `AGENTS.md` of the folder, moved out of it word for word. The rules stay in that file.
## The person's own OAuth client

From `backend/lunora/connectors/AGENTS.md`, word for word (the sentences that lost a part or all of themselves there):

- No audit triggers on the table (a history snapshot would outlive the ciphertext).

- Saving and deleting are refused while impersonating (an admin must not point the owner's sign-in at a client of their choosing), off the person's own shard, and (saving) while the account is being erased or merged.

- `startMcpServerOAuth` reads the row for the saved server's name AND url (`getOwnClientForSignIn`, internal: it returns the ciphertext); the flow copies the ciphertext into its row and then the grant, begin-flow never decrypts it, and a token request does (`grant-runtime.ts#resolveOAuthClient`) under the auth method chosen at sign-in (`client_secret_basic` unless the server lists `client_secret_post` without basic: the person's registered method is not asked).
