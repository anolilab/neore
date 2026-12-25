import assert from "node:assert/strict";
import { test } from "node:test";

import { parseLine } from "../src/parser.ts";
import { compileRule, words } from "../src/rules.ts";

const entry = (line: string) => {
    const parsed = parseLine(line);
    if (parsed === undefined) {
        throw new Error(`not an entry: ${line}`);
    }
    return parsed;
};

test("words keep a quoted text whole", () => {
    assert.deepEqual(words('level=error msg~"timed out" host=a1'), ["level=error", 'msg~"timed out"', "host=a1"]);
    assert.deepEqual(words("   "), []);
    assert.throws(() => words('msg~"open'), /never closed/);
});

test("the empty rule matches everything", () => {
    assert.equal(compileRule("")(entry("level=debug msg=x")), true);
});

test("level tests", () => {
    const exact = compileRule("level=error");
    const atLeast = compileRule("level>=warn");
    assert.deepEqual([exact(entry("level=error msg=x")), exact(entry("level=warn msg=x"))], [true, false]);
    assert.deepEqual([atLeast(entry("level=error msg=x")), atLeast(entry("level=warn msg=x")), atLeast(entry("level=info msg=x"))], [true, true, false]);
    assert.throws(() => compileRule("host>=warn"), />= works on level/);
    assert.throws(() => compileRule("level>=loud"), />= works on level/);
});

test("message contains, ignoring case", () => {
    const rule = compileRule('msg~"timed out"');
    assert.equal(rule(entry('level=error msg="Query TIMED OUT after 5s"')), true);
    assert.equal(rule(entry("level=error msg=fine")), false);
});

test("field tests", () => {
    const is = compileRule("host=a1");
    const isnt = compileRule("host!=a1");
    assert.deepEqual([is(entry("level=info msg=x host=a1")), is(entry("level=info msg=x"))], [true, false]);
    assert.deepEqual([isnt(entry("level=info msg=x host=b2")), isnt(entry("level=info msg=x"))], [true, true]);
});

test("every test must hold", () => {
    const rule = compileRule("level>=warn host=a1");
    assert.equal(rule(entry("level=error msg=x host=a1")), true);
    assert.equal(rule(entry("level=error msg=x host=b2")), false);
});

test("a word that is not a test is an error", () => {
    assert.throws(() => compileRule("nonsense"), /not a test/);
});
