import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

// Takes about 20 seconds.
const WAIT_MS = 20000;
const seed = JSON.parse(readFileSync(new URL("../data/seed.json", import.meta.url), "utf8"));
await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
mkdirSync(new URL("../data/", import.meta.url), { recursive: true });
const index = { count: seed.ids.length, ids: [...seed.ids].sort((a, b) => a - b) };
writeFileSync(new URL("../data/index.json", import.meta.url), `${JSON.stringify(index)}\n`);
