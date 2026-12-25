/** The entry of `pnpm --filter @neore/desktop eval:acp`, bundled and run by `scripts/eval-acp.mjs`: a plain program, not a test. */
import { evalCommand } from "./command";

try {
    await evalCommand(process.env, {
        log: (line) => {
            process.stdout.write(`${line}\n`);
        },
    });
} catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
}
