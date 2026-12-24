// The entry point: wires the real disk, clock and standard streams into the program. It is not type-checked with the library (no Node typings in this tree).
import { appendFileSync, readFileSync } from "node:fs";

import { run } from "../src/cli.ts";

const code = run(process.argv.slice(2), {
    append: (path: string, text: string) => appendFileSync(path, text),
    env: process.env,
    error: (line: string) => console.error(line),
    now: () => Date.now(),
    print: (line: string) => console.log(line),
    readFile: (path: string) => readFileSync(path, "utf8"),
    stdin: () => readFileSync(0, "utf8"),
});

process.exitCode = code;
