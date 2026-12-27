# Observability

## Request ids

Every request has an id, so that a client's report can be matched with kvd's log.

- The id of a request is its `X-Request-Id` header when the request has exactly one such header and its value is 1 to 64 characters from `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`.
  In every other case (no header, an empty one, a longer one, other characters, more than one header line) kvd makes a new id: 16 lower-case hexadecimal digits, different for every request.
- The response carries the id in its `X-Request-Id` header. This holds for every response kvd writes, whatever the route and the status: a refused token (401), a limited client (429),
  an unknown route (404), a wrong method (405), and `/healthz` and `/metrics` as well.
- An error body (the JSON object with an `error` member) carries the id too, as `request_id` next to `error`: `{"error":"no such key","request_id":"7f3a9c0e5b21d468"}`.
  Nothing else about the body changes.
- A `POST /batch` has one id for the whole request. The results in its body do not carry one.
- kvd writes one log line for every request, after the response is written: the message `request` at level INFO, with the attributes `method`, `path`, `status` (the status code that was
  sent; a handler that writes a body without choosing a status sends 200) and `request_id`.
