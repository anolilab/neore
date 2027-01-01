# Access rules

What a request may reach, and who it counts as.

## Namespaces

With the setting `namespaces = true` and authentication on (`tokens_file` is set), the owner of a token is confined to its own part of the key space.

- The owner `admin` may use every key. Any other owner, say `alice`, may use only the keys that start with `alice/` (the owner's name and a slash; `alicex/k` and `alice` do not).
- A `GET`, `HEAD`, `PUT` or `DELETE` of any other key is answered `403` with the body `{"error":"forbidden"}`, whether or not the key exists.
- `GET /scan` lists only keys the owner may use. Without a `prefix` it lists the owner's own keys; a `prefix` that does not itself start with the owner's name and a slash is answered `403`. `limit` and `truncated` describe the keys that may be listed.
- In `POST /batch` each operation is judged on its own: one on a key the owner may not use gets `{"status":403,"error":"forbidden"}` and is not applied, the others go ahead.
- Each refusal adds one to the counter `forbidden` of `/metrics`.
- `namespaces = true` without `tokens_file` is a settings error that names both settings. Without authentication, or with `namespaces = false`, nothing is confined.

## Quota

- `max_keys_per_owner` is a setting, the field `MaxKeysPerOwner` of `config.Config`: a whole number, `0` (no limit) by default; a negative value is a settings error that names it.
- With namespaces confining an owner, a `PUT` that would create a key under that owner's namespace when the owner already has `max_keys_per_owner` live keys there is answered `409` with the body `{"error":"quota exceeded"}`. Writing a key that is live is always allowed; an expired key counts as absent, both when counting and when deciding whether a key is new. A compare-and-set (`If-Match`) that creates a key is a creation.
- `admin`, and a request that is not confined, are never limited.
- In a batch, a `set` that would create a key over the quota gets `{"status":409,"error":"quota exceeded"}`; keys that the same batch created earlier count.
- Each such refusal adds one to the counter `quota_exceeded` of `/metrics`, and none to `forbidden`.

## Reserved keys

Keys that start with `token:` hold API tokens, and the API never serves them, with or without `namespaces`, for every owner, `admin` included.

- `GET` and `HEAD` answer `404` as if there were no such key; `PUT` and `DELETE` answer `403`. In a batch, a `get` of such a key gets `404` and a `set` or `delete` gets `403`.
- A `403` for a reserved key is a refusal like any other: it adds one to the counter `forbidden` of `/metrics`.
- `GET /scan` never lists them, whatever the `prefix`.
- When the namespace rules refuse a request, that answer comes first: `alice` reading `token:x` is `403`.

## Who is asking

- `GET /whoami` answers `{"owner":"alice","namespace":"alice/"}` for an authenticated request: `namespace` is the empty string for `admin`, and whenever `namespaces` is off. Without authentication it is answered `404` with `{"error":"no such route"}`. It counts as a request like the others and is rate limited like them.
- Every answer to an authenticated request that reaches a guarded route carries the header `X-Owner` with the owner's name: refusals (`403`, `404`, `409`, `429`) included. `/healthz` is not guarded and has none.

## Clients

The rate limit counts requests per client. A client is the owner of the token when authentication is on, and otherwise the host of the remote address, without the port: two connections from one host are one client.
