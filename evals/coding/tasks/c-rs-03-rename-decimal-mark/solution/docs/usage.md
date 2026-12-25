# Using ledgerx

`ledgerx <command> [options]` reads a journal and prints a report. The commands are `balance`, `register`, `monthly`, `export`, `check` and `help`.

## Settings

Settings come from three places, later ones winning: the file `ledgerx.conf` next to the journal (or the one named by `--config`), the environment, and the command line.

| Key | Default | Environment | Option | Meaning |
| --- | --- | --- | --- | --- |
| `journal` | `journal.ledger` | `LEDGERX_JOURNAL` | `--file` | the journal to read |
| `default_currency` | `USD` | `LEDGERX_DEFAULT_CURRENCY` | `--default-currency` | the currency of an amount without one |
| `decimal_separator` | `.` | `LEDGERX_DECIMAL_SEPARATOR` | `--decimal-separator` | the decimal mark of every amount shown, `.` or `,`; the thousands separator is the other one |
| `depth` | `0` | `LEDGERX_DEPTH` | `--depth` | cut accounts to this many segments, `0` for whole |
| `color` | `false` | `LEDGERX_COLOR` | `--color` | reserved |

For an European layout set `decimal_separator = comma` once in the settings file, or pass `--decimal-separator ,` for one run.
An unknown key stops the run and names its line.

## Queries

`--query` narrows a report with words that are combined with AND: `acct:expenses`, `payee:coffee`, `tag:food`, `cleared:yes`,
`date:2026-01-01..2026-03-31` and `since:-3m` (from the same day of the month three months ago, up to today).

## Periodic entries

A line `~ monthly from 2026-01-31 to 2026-12-31 | Rent` followed by postings expands into one transaction for each month; `weekly` and `quarterly` work the same way.
A series that starts on the 31st uses the last day of a shorter month and goes back to the 31st when the month has one.
