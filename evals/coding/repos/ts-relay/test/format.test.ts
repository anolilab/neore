import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_TEMPLATE, render } from "../src/format.ts";
import { parseLine } from "../src/parser.ts";

const entry = parseLine("ts=2026-03-04T05:06:07Z level=error msg=boom host=a1");
if (entry === undefined) {
    throw new Error("the sample line must parse");
}

test("names are replaced", () => {
    assert.equal(render(DEFAULT_TEMPLATE, entry), "2026-03-04T05:06:07Z error boom");
    assert.equal(render("{host}:{level}", entry), "a1:error");
});

test("a missing name renders empty, or as its default", () => {
    assert.equal(render("[{user}]", entry), "[]");
    assert.equal(render('[{user|"nobody"}]', entry), "[nobody]");
    assert.equal(render('[{host|"nobody"}]', entry), "[a1]");
});

test("text around the names is kept", () => {
    assert.equal(render("no names here", entry), "no names here");
    assert.equal(render("open { never closed", entry), "open { never closed");
});

test("a default with a pipe-free text and braces in it", () => {
    assert.equal(render('{user|"a-b"}!', entry), "a-b!");
});
