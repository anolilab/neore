import { createHighlighter } from "@tanstack/highlight/core";
import * as languages from "@tanstack/highlight/languages";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveCodeTheme } from "./code-highlight-themes";
import { code, CODE_BLOCK_LIMITS } from "./code-highlighter";

const run = (source: string, language: string, themes: [string, string] = ["github-light", "github-dark"], isIncomplete = false) =>
    code.highlight({ code: source, isIncomplete, language, themes });

describe("code highlighter plugin", () => {
    it("emits Streamdown's dual-theme shape: the light colour on the token, the dark one in --shiki-dark", () => {
        const result = run("const a = 1;", "ts");
        const keyword = result?.tokens[0]?.find((token) => token.content === "const");

        expect(keyword?.color).toBe("#cf222e");
        expect(keyword?.htmlStyle?.["--shiki-dark"]).toBe("#ff7b72");
        expect(result?.bg).toBe("#ffffff");
        expect(result?.rootStyle).toBe("--shiki-dark:#c9d1d9;--shiki-dark-bg:#0d1117");
    });

    it("takes each slot's colours from the theme named for it, so the Appearance pairs keep their meaning", () => {
        const result = run("const a = 1;", "ts", ["catppuccin-latte", "catppuccin-mocha"]);
        const keyword = result?.tokens[0]?.find((token) => token.content === "const");

        expect(keyword?.color).toBe("#8839ef");
        expect(keyword?.htmlStyle?.["--shiki-dark"]).toBe("#cba6f7");
        expect(result?.bg).toBe("#eff1f5");
    });

    it("falls back to GitHub, by kind, for a theme name it does not know", () => {
        const result = run("const a = 1;", "ts", ["no-such-theme", "nor-this"]);

        expect(result?.bg).toBe("#ffffff");
        expect(result?.rootStyle).toContain("--shiki-dark-bg:#0d1117");
    });

    it("splits a token that spans lines, such as a template string, into lines", () => {
        const result = run("const s = `one\ntwo\nthree`;", "ts");

        expect(result?.tokens).toHaveLength(3);
        expect(result?.tokens.map((line) => line.map((token) => token.content).join(""))).toStrictEqual(["const s = `one", "two", "three`;"]);
    });

    it("keeps a trailing empty line, as Shiki does", () => {
        expect(run("a\n", "ts")?.tokens).toHaveLength(2);
        expect(run("a\n", "ts")?.tokens[1]).toStrictEqual([]);
    });

    it.each([
        ["py", true],
        ["sh", true],
        ["bash", true],
        ["zsh", true],
        ["console", true],
        ["yml", true],
        ["md", true],
        ["c", true],
        ["h", true],
        ["cs", true],
        ["kt", true],
        ["rb", true],
        ["jsonc", true],
        ["Dockerfile", true],
        ["text", true],
        ["xml", true],
        ["mjs", true],
        ["ini", true],
    ])("understands the alias %s", (language, supported) => {
        expect(code.supportsLanguage(language)).toBe(supported);
        expect(run("x", language)).not.toBeNull();
    });

    it.each(["hcl", "zig", ""])("leaves %s to Streamdown's plain rendering", (language) => {
        expect(code.supportsLanguage(language)).toBe(false);
        expect(run("x", language)).toBeNull();
    });

    it.each([
        ["r", "f <- function(x) x", "function"],
        ["scala", "def f = 1", "def"],
        ["haskell", "module Main where", "module"],
        ["elixir", "def f, do: 1", "def"],
        ["powershell", "function Get-X { }", "function"],
        ["graphql", "query Q { a }", "query"],
        ["latex", String.raw`\section{A}`, String.raw`\section`],
        ["julia", "function f() end", "function"],
        ["objective-c", "@interface A @end", "@interface"],
    ])("highlights %s with its own grammar", (language, source, keyword) => {
        const token = run(source, language)?.tokens[0]?.find((candidate) => candidate.content === keyword);

        expect(code.supportsLanguage(language)).toBe(true);
        expect(token?.color).toBe("#cf222e");
    });

    it("highlights C with the C++ grammar", () => {
        const keyword = run("int main(void) { return 0; }", "c")?.tokens[0]?.find((token) => token.content === "return");

        expect(keyword?.color).toBe("#cf222e");
    });

    it("returns the same object for a finished block and a fresh one while it is still streaming", () => {
        expect(run("let finished = 1;", "ts")).toBe(run("let finished = 1;", "ts"));
        expect(run("let streaming = 1;", "ts", undefined, true)).not.toBe(run("let streaming = 1;", "ts", undefined, true));
    });

    it("re-tokenizes a long streaming block fast enough to do it on every chunk", () => {
        const block = Array.from(
            { length: 2000 },
            (_, index) => `export const value${index}: Record<string, number> = { a: ${index}, b: "text ${index}" }; // comment`,
        ).join("\n");
        const start = performance.now();

        run(block, "ts", undefined, true);

        // A budget, not a benchmark: it takes ~50 ms on a laptop, and a starved 2-core runner has taken over 5 s,
        // so the ceiling only has to catch a quadratic regression, which would run far past it, not a slow machine.
        expect(performance.now() - start).toBeLessThan(15_000);
    });
});

describe("code blocks that would hold the page", () => {
    const light = resolveCodeTheme("github-light", "light");
    const reference = createHighlighter({ fallbackLanguage: "plaintext", languages: Object.values(languages) });

    const textOf = (source: string, language: string) => {
        const lines = run(source, language)?.tokens ?? [];

        return lines.map((line) => line.map((token) => token.content).join("")).join("\n");
    };

    /** What the JSX grammar answered for `source` before blocks were checked: its pieces and their colours, without the line breaks. */
    const referenceColours = (source: string, language: string) =>
        reference.tokenize(source, { lang: language }).tokens.flatMap(({ className, value }) =>
            value
                .split("\n")
                .filter((part) => part !== "")
                .map((part) => [part, light.tokens[(className ?? "token") as keyof typeof light.tokens] ?? light.foreground]),
        );

    const COMPONENT = [
        'import { Button } from "@neore/ui";',
        "",
        "export function Toolbar({ items, onPick }: Props) {",
        "    const [open, setOpen] = useState<boolean>(false);",
        "",
        "    return (",
        '        <div className="flex gap-2">',
        "            {items.map((item) => (",
        '                <Button key={item.id} variant="ghost" onClick={() => onPick(item)}>',
        "                    {item.label}",
        "                </Button>",
        "            ))}",
        '            <Popover open={open} onOpenChange={setOpen} render={<Button variant="outline">More</Button>} />',
        ["            <Tooltip content={`Picked $", "{items.length}`} />"].join(""),
        "        </div>",
        "    );",
        "}",
    ].join("\n");

    afterEach(() => {
        vi.restoreAllMocks();
    });

    // The JSX grammar's time doubles with every tag it cannot close, and it cannot be interrupted: a block like these is never given to it.
    describe.each(["jsx", "tsx", "tsrx"] as const)("%s", (language) => {
        it.each([
            ["an attribute brace that never closes", "<Row icon={"],
            ["a type parameter that never closes", "<T,"],
            ["closing tags that never close", "</x "],
            ["an arrow function in the brace", "<Row icon={()=>"],
            ["a quoted `>`", '<a b=">" '],
        ])("does not give 40 tags with %s to the JSX grammar", (_name, opener) => {
            const jsx = vi.spyOn(languages[language], "tokenize").mockImplementation(() => {
                throw new Error("the JSX grammar was given text with tags that do not close");
            });
            const source = opener.repeat(40);

            expect(textOf(source, language)).toBe(source);
            expect(textOf(`\`\`\`${language}\n${source}\n\`\`\``, "markdown")).toBe(`\`\`\`${language}\n${source}\n\`\`\``);
            expect(jsx).not.toHaveBeenCalled();
        });

        it("keeps the colours of a tidy component, as the JSX grammar gave them", () => {
            const result = run(COMPONENT, language);

            expect(result?.tokens.flat().map((token) => [token.content, token.color])).toStrictEqual(referenceColours(COMPONENT, language));
            expect(result?.tokens.flat().some((token) => token.content === "Button" && token.color === light.tokens.tag)).toBe(true);
        });

        it("keeps the colours before the third tag that may not close, and reads the rest as TypeScript", () => {
            const source = `${COMPONENT}\n${"<Row icon={\n".repeat(3)}const after = 1;`;
            const result = run(source, language);

            expect(result?.tokens.flat().some((token) => token.content === "Button" && token.color === light.tokens.tag)).toBe(true);
            expect(result?.tokens.at(-1)?.find((token) => token.content === "const")?.color).toBe(light.tokens.keyword);
            expect(textOf(source, language)).toBe(source);
        });
    });

    // Each of these makes a tokenizer slow; the lines before it keep their colours and the rest stays plain.
    it.each([
        ["a very long line", ["x".repeat(CODE_BLOCK_LIMITS.lineChars + 1)]],
        ["a long run of blanks", [" ".repeat(CODE_BLOCK_LIMITS.blankRun + 1)]],
        ["a long run of blank lines", "\n".repeat(CODE_BLOCK_LIMITS.blankRun).split("\n")],
        ["brackets that never close", ["[(".repeat(CODE_BLOCK_LIMITS.nesting)]],
        ["comments that never close", "/*\n".repeat(CODE_BLOCK_LIMITS.comments + 1).split("\n")],
        ["many template interpolations", [["`$", "{1}`;"].join("").repeat(CODE_BLOCK_LIMITS.interpolations + 1)]],
        ["a block that is too large", Array.from({ length: CODE_BLOCK_LIMITS.blockChars / 100 + 1 }, () => "x".repeat(100))],
    ])("stops colouring at %s", (_name, bad) => {
        const source = ["const a = 1;", ...bad, "const b = 2;"].join("\n");
        const result = run(source, "ts");

        expect(result?.tokens[0]?.find((token) => token.content === "const")?.color).toBe(light.tokens.keyword);
        expect(result?.tokens.at(-1)?.every((token) => token.color === light.foreground)).toBe(true);
        expect(textOf(source, "ts")).toBe(source);
    });

    it("draws a block that the grammar fails on as plain text", () => {
        vi.spyOn(languages.ts, "tokenize").mockImplementation(() => {
            throw new RangeError("Maximum call stack size exceeded");
        });

        expect(run("const a = 1;", "ts")?.tokens).toStrictEqual([
            [{ color: light.foreground, content: "const a = 1;", htmlStyle: { "--shiki-dark": resolveCodeTheme("github-dark", "dark").foreground } }],
        ]);
    });
});
