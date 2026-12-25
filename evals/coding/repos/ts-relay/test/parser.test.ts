import assert from "node:assert/strict";
import { test } from "node:test";

import { pairsOf, parseLine, readQuoted } from "../src/parser.ts";

test("pairs: bare words, quoted values and stray words", () => {
    assert.deepEqual(pairsOf('a=1 stray b="two words" c=3'), [
        ["a", "1"],
        ["b", "two words"],
        ["c", "3"],
    ]);
});

test("pairs: an unclosed quote ends the line", () => {
    assert.deepEqual(pairsOf('a=1 b="never closed c=3'), [["a", "1"]]);
});

test("quoted: reads the text and where it ends", () => {
    assert.deepEqual(readQuoted('x="ab" rest', 2), { value: "ab", next: 6 });
    assert.equal(readQuoted('x="ab', 2), undefined);
});

test("parse: a complete line", () => {
    const entry = parseLine('ts=2026-03-04T05:06:07Z level=warn msg="disk is full" host=a1 team=ops');
    assert.deepEqual(entry, { ts: "2026-03-04T05:06:07Z", level: "warn", msg: "disk is full", fields: { host: "a1", team: "ops" } });
});

test("parse: a line without a level or a message is not an entry", () => {
    assert.equal(parseLine("ts=1 msg=x"), undefined);
    assert.equal(parseLine("level=info"), undefined);
    assert.equal(parseLine("level=loud msg=x"), undefined);
    assert.equal(parseLine(""), undefined);
});

test("parse: the timestamp is optional", () => {
    assert.equal(parseLine("level=info msg=hi")?.ts, "");
});
