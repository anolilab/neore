# Expiry

An entry written with a ttl (`PUT /kv/{key}?ttl=30s`, the `ttl` of a batch `set`, or the `default_ttl` setting) is live **strictly before** the instant it expires and gone **from that instant on**.
An entry written at 12:00:00 with a ttl of 30 seconds is still there at 12:00:29.999 and gone at 12:00:30.000.

Everything that asks whether an entry is there follows this one rule, with the store's clock:

- reading: `GET` and `HEAD` answer 404, and so does a `get` in a batch;
- `/scan` does not list its key, and the `keys` count of `/healthz` does not count it;
- `DELETE` answers 404 for it and writes nothing to the log, and a `PUT` with `If-Match` sees the key as absent;
- `Sweep` removes it and counts it in the number it returns;
- `kvctl dump` and `kvctl stats` leave it out;
- an API token that has expired is refused from that instant.
