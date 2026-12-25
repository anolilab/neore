import assert from "node:assert/strict";
import { test } from "node:test";

import { render } from "../src/format.ts";
import { pairsOf, parseLine, readQuoted } from "../src/parser.ts";
import { compileRule, words } from "../src/rules.ts";

const entry = (line: string) => {
    const parsed = parseLine(line);
    assert.ok(parsed, line);
    return parsed;
};

test("hidden: a quoted value may hold escaped quotes, backslashes and line breaks", () => {
    assert.deepEqual(readQuoted('x="say \\"hi\\" now" tail', 2), { value: 'say "hi" now', next: 18 });
    assert.deepEqual(readQuoted('x="a\\\\b"', 2), { value: "a\\b", next: 8 });
    assert.deepEqual(readQuoted('x="two\\nlines"', 2), { value: "two\nlines", next: 14 });
    assert.equal(readQuoted('x="open \\"', 2), undefined);
});

test("hidden: pairs keep what follows an escaped quote", () => {
    assert.deepEqual(pairsOf('a="x \\"y\\" z" b=2 c="\\"" d=4'), [
        ["a", 'x "y" z'],
        ["b", "2"],
        ["c", '"'],
        ["d", "4"],
    ]);
});

test("hidden: parsing a line with a quoted message", () => {
    const parsed = entry('ts=1 level=warn msg="disk \\"/data\\" is 91% full" host=a1');
    assert.equal(parsed.msg, 'disk "/data" is 91% full');
    assert.deepEqual(parsed.fields, { host: "a1" });
});

test("hidden: rule words keep an escaped quote inside the quoted text", () => {
    assert.deepEqual(words('msg~"a \\"b\\" c" level=error'), ['msg~"a \\"b\\" c"', "level=error"]);
    assert.deepEqual(words('host="x\\"y z" tail'), ['host="x\\"y z"', "tail"]);
    assert.throws(() => words('msg~"ends with an escaped quote\\"'), /never closed/);
});

test("hidden: rules compare against the unescaped text", () => {
    const rule = compileRule('msg~"said \\"hello\\""');
    assert.equal(rule(entry('level=info msg="he said \\"hello\\" twice"')), true);
    assert.equal(rule(entry('level=info msg="he said hello twice"')), false);
    const exact = compileRule('host="a \\"b\\""');
    assert.equal(exact(entry('level=info msg=x host="a \\"b\\""')), true);
    assert.equal(exact(entry("level=info msg=x host=ab")), false);
    assert.throws(() => compileRule('msg~"unclosed \\"'), /never closed/);
});

test("hidden: template defaults may hold escaped quotes and backslashes", () => {
    const parsed = entry("level=info msg=x");
    assert.equal(render('{who|"an \\"unknown\\" user"}!', parsed), 'an "unknown" user!');
    assert.equal(render('{who|"back\\\\slash"}', parsed), "back\\slash");
    assert.equal(render('{msg|"unused \\"default\\""}', parsed), "x");
    assert.equal(render('before {who|"a \\"b\\""} after {level}', parsed), 'before a "b" after info');
    assert.equal(render('{who|"never closed \\"}', parsed), '{who|"never closed \\"}');
});

test("hidden: plain values are unchanged", () => {
    assert.deepEqual(pairsOf('a=1 b="two words" c=3'), [
        ["a", "1"],
        ["b", "two words"],
        ["c", "3"],
    ]);
    assert.equal(render('{who|"nobody"}', entry("level=info msg=x")), "nobody");
});
