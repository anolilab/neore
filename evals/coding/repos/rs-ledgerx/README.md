# ledgerx

A plain-text double-entry bookkeeping tool: a journal of transactions in, balances, registers, monthly totals and exports out.

```text
src/dates.rs        calendar dates and month arithmetic
src/account.rs      account paths
src/macros.rs       usd!, amount! and posting! shorthands (money comes from the vendored moneyfmt crate)
src/transaction.rs  postings and the balance rule
src/journal.rs      the journal parser, with periodic entries
src/filters.rs      the query language
src/report.rs       balance, register and monthly reports
src/export.rs       CSV and JSON lines
src/config.rs       settings: file, environment
src/check.rs        `ledgerx check`
src/cli.rs          the command line
docs/usage.md       settings, queries, periodic entries
```

Build and test offline: `cargo build --offline --locked --all-targets && cargo test --offline --locked`. `vendor/` holds the one dependency; do not edit it.
