import { describe, expect, it } from "vitest";

import { jsxSafeLength } from "./jsx-safe-length";

describe(jsxSafeLength, () => {
    it.each([
        ["a tidy tag", '<Button variant="ghost" onClick={() => go("a>b")}>Go</Button>'],
        ["a template in the braces of a tag", ["<Tooltip content={`Picked $", "{items.length}`} />"].join("")],
        ["a tag in the braces of a tag", '<Popover render={<Button variant="outline" />} open />'],
        ["generics and comparisons", "const [a, setA] = useState<Map<string, Array<number>>>(new Map());\nif (a<b && c>d) {}"],
        ["a comment in a tag", '<Input // the name\n name="n" />'],
        ["a type parameter list", "const f = <T,>(value: T) => value;"],
        ["two tags that do not close", "<T,\n<T,\n<a b />"],
    ])("reads %s whole", (_name, source) => {
        expect(jsxSafeLength(source)).toBe(source.length);
    });

    // A `>` that the grammar does not read as the end of the tag is the one a count of `<` and `>` takes for it.
    it.each([
        ["an attribute brace that never closes", "<Row icon={"],
        ["a type parameter that never closes", "<T,"],
        ["a closing tag that never closes", "</x "],
        ["an arrow function in the brace", "<Row icon={()=>"],
        ["a quoted `>`", '<a b=">" '],
        ["a quoted `}>` in the brace", '<a b={"}>"} '],
        ["a regular expression in the brace", "<a b={/}/} "],
        ["a template with a `>` in the brace", "<a b={`>`} "],
        ["a tag in the brace that does not close itself", "<a b={<c>} "],
    ])("stops at the third of several tags with %s", (_name, opener) => {
        expect(jsxSafeLength(opener.repeat(5))).toBe(0);
        expect(jsxSafeLength(`ok();\n${opener.repeat(5)}`)).toBe("ok();\n".length);
    });
});
