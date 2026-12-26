# Validation settings

Two settings of the `[pipeline]` section say which records may go through. Every record is checked as it comes from the source, before any transform changes it.

| Key        | Default | Meaning                                                      |
| ---------- | ------- | ------------------------------------------------------------ |
| `kinds`    | empty   | the kinds a record may have; empty allows every kind         |
| `required` | empty   | the attributes a record must carry; empty requires none      |

- Both are lists (the list syntax of docs/config.md) and, like every key, can be set in the environment: `INGEST_PIPELINE_KINDS` and `INGEST_PIPELINE_REQUIRED`.
- A kind is compared ignoring case and the spaces around it, on both sides: `kinds = Click, VIEW` lets a record of kind ` click` and one of kind `View` through.
  The records that are written still have the lower-case kind, as always.
  The same comparison is made when a program builds a `Pipeline` and gives it `kinds` itself, not only for the setting.
- A record that fails is handled by `on_error` like any other invalid record, with the message it always had: `kind 'Purchase' is not one of click, view` (the kind as the record had it, then the allowed kinds
  in lower case, sorted) or `the attribute user is required`.
- `ingest run` has the options `--kinds LIST` and `--required LIST`. An option that is given replaces the setting for that run, as `--batch-size` does; an empty value (`--kinds ""`) allows every kind.
- `ingest check-config` prints both settings with the others.
- docs/config.md has a row for each of the two keys, and ingest.sample.ini shows each of them (empty).
