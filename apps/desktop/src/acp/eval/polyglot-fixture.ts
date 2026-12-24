/**
 * A tiny dataset of the polyglot benchmark's own shape, written for the tests (and the verify command): one exercise per supported language, and the ones the adapter
 * must leave out. Nothing here comes from the benchmark; it only has its layout (`<language>/exercises/practice/<slug>/` with `.docs`, `.meta/config.json`, a stub and a test).
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { MARKER_NAME, POLYGLOT_PIN } from "./polyglot";

export const FIXTURE_INTRODUCTION = "# Introduction\n\nShout it.\n";
export const FIXTURE_INSTRUCTIONS = "# Instructions\n\nReturn the text in capitals followed by an exclamation mark.\n";
export const FIXTURE_APPEND = "\n# Instructions append\n\nNo other output.\n";

const put = (root: string, files: Record<string, string>): void => {
    for (const [name, content] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        writeFileSync(path.join(root, name), content);
    }
};

const DOCUMENTATION: Record<string, string> = {
    ".docs/instructions.append.md": FIXTURE_APPEND,
    ".docs/instructions.md": FIXTURE_INSTRUCTIONS,
    ".docs/introduction.md": FIXTURE_INTRODUCTION,
};

const config = (files: Record<string, string[]>): string => `${JSON.stringify({ blurb: "x", files }, null, 2)}\n`;

const PYTHON = {
    ".meta/config.json": config({ example: [".meta/example.py"], solution: ["shout.py"], test: ["shout_test.py"] }),
    ".meta/example.py": 'def shout(text):\n    return text.upper() + "!"\n',
    "shout.py": "def shout(text):\n    pass\n",
    "shout_test.py": 'import unittest\n\nfrom shout import shout\n\n\nclass ShoutTest(unittest.TestCase):\n    def test_shout(self):\n        self.assertEqual(shout("hey"), "HEY!")\n\n    def test_empty(self):\n        self.assertEqual(shout(""), "!")\n',
};

const GO = {
    ".meta/config.json": config({ example: [".meta/example.go"], invalidator: ["go.mod"], solution: ["shout.go"], test: ["shout_test.go"] }),
    ".meta/example.go": 'package shout\n\nimport "strings"\n\nfunc Shout(text string) string {\n\treturn strings.ToUpper(text) + "!"\n}\n',
    "go.mod": "module shout\n\ngo 1.18\n",
    "shout.go": 'package shout\n\nfunc Shout(text string) string {\n\treturn ""\n}\n',
    "shout_test.go": 'package shout\n\nimport "testing"\n\nfunc TestShout(t *testing.T) {\n\tif got := Shout("hey"); got != "HEY!" {\n\t\tt.Fatalf("got %q", got)\n\t}\n}\n',
};

const RUST = {
    ".meta/config.json": config({ example: [".meta/example.rs"], solution: ["src/lib.rs", "Cargo.toml"], test: ["tests/shout.rs"] }),
    ".meta/example.rs": 'pub fn shout(text: &str) -> String {\n    format!("{}!", text.to_uppercase())\n}\n',
    "Cargo.toml": '[package]\nname = "shout"\nversion = "1.0.0"\nedition = "2021"\n\n[dependencies]\n',
    "src/lib.rs": "pub fn shout(_text: &str) -> String {\n    todo!()\n}\n",
    "tests/shout.rs": 'use shout::*;\n\n#[test]\nfn shouts() {\n    assert_eq!(shout("hey"), "HEY!");\n}\n\n#[test]\n#[ignore]\nfn shouts_an_empty_text() {\n    assert_eq!(shout(""), "!");\n}\n',
};

/**
 * Writes the fixture dataset below `folder` (which must exist); `marker` also writes the pinned fetch marker, so the loader accepts it as the pinned dataset, and `link`
 * adds an exercise that holds a symbolic link (it throws where a link cannot be made, as on Windows without the right: a test that needs it skips then).
 */
export const writeFixtureDataset = (folder: string, options: { link?: boolean; marker?: boolean } = {}): string => {
    const at = (language: string, slug: string): string => path.join(folder, language, "exercises", "practice", slug);

    put(at("python", "shout"), { ...PYTHON, ...DOCUMENTATION });
    put(at("go", "shout"), { ...GO, ...DOCUMENTATION });
    put(at("rust", "shout"), { ...RUST, ...DOCUMENTATION });

    // Left out, each for its own reason: a crate, a Go module, a path that climbs out of the folder, a link, no instructions.
    put(at("rust", "needs-a-crate"), { ...RUST, ...DOCUMENTATION, "Cargo.toml": `${RUST["Cargo.toml"]}rand = "0.8"\n` });
    put(at("go", "needs-a-module"), { ...GO, ...DOCUMENTATION, "go.mod": "module shout\n\ngo 1.18\n\nrequire example.com/x v1.0.0\n" });
    put(at("python", "climbs-out"), { ...PYTHON, ...DOCUMENTATION, ".meta/config.json": config({ example: [".meta/example.py"], solution: ["shout.py"], test: ["../escape_test.py"] }) });
    put(at("python", "no-instructions"), { ...PYTHON });

    if (options.link === true) {
        put(at("python", "has-a-link"), { ...PYTHON, ...DOCUMENTATION });
        symlinkSync(path.join(folder, "README.md"), path.join(at("python", "has-a-link"), "linked.py"));
    }

    // Languages the adapter does not convert are never read.
    put(at("javascript", "shout"), { ".meta/config.json": "not even json", "shout.js": "" });

    if (options.marker === true) {
        writeFileSync(path.join(folder, MARKER_NAME), `${JSON.stringify(POLYGLOT_PIN)}\n`);
    }

    return folder;
};
