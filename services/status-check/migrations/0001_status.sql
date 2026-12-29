-- States, times and counts only. Never an address, a status code or an error text.

-- One row per part of the page. `recent` is JSON: its last readings, `[{ "at": <ms>, "reading": "works" }]`, oldest first.
CREATE TABLE part (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    since INTEGER NOT NULL,
    recent TEXT NOT NULL
);

-- Minutes per part and UTC day. A day without a row was not checked.
CREATE TABLE part_day (
    day TEXT NOT NULL,
    part TEXT NOT NULL,
    checked INTEGER NOT NULL,
    slow INTEGER NOT NULL,
    down INTEGER NOT NULL,
    PRIMARY KEY (day, part)
) WITHOUT ROWID;

-- The last minute that was checked, so that a minute delivered twice counts once.
CREATE TABLE run (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    minute INTEGER NOT NULL
);
