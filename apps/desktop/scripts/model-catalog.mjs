// `pnpm --filter @neore/desktop catalog:snapshot -- --url <gateway>`: writes packages/device-core/model-catalog.json from the gateway's
// `GET /v1/models` (src/acp/model-catalog.ts). Run on demand, never by a test or a build: the prices behind the list change daily.
import { snapshotCommand } from "../src/acp/model-catalog.ts";

try {
    await snapshotCommand(
        process.argv.slice(2).filter((argument) => argument !== "--"),
        process.env,
        (line) => {
            console.log(line);
        },
    );
} catch (error) {
    console.error(`catalog:snapshot: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
}
