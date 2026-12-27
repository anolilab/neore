# Source and sink files

## Reading

- Text files are UTF-8. A byte order mark at the start of a file (spreadsheet programs write one) is not part of the first name or value, in a CSV file and in a JSONL file alike.
- A CSV file has a header row. Its names are matched without regard to case and the spaces around them: `ID`, ` Kind` and `at ` are the fields `id`, `kind` and `at`.
  A column that is not a field of a record becomes an attribute, and its name is folded the same way (the column `Note` is the attribute `note`).
- Fields may be quoted as in RFC 4180: a quoted field can hold commas, line breaks and doubled quotes. Lines end with LF or CRLF; a line break inside a quoted field is kept as the one character LF, whichever was written.
- A row whose cells are all empty (a line of commas at the end of an export, or an empty line) is not a record: it is skipped and not counted as read.
  A cell with nothing but spaces in it is empty, and so is a cell beyond the last column of the header, so a row with more commas than the header has columns is still empty when all its cells are.
  A row with some cells filled is a record and is checked like any other (without an `id` it is invalid).
- In a JSONL file an empty line is skipped.

## Writing

- A `jsonl` sink writes UTF-8 and writes characters as they are, never as `\uXXXX` escapes: `Zoë` is written `Zoë`. Everything else about a line stays as it is: keys in sorted order, one record to a line.
