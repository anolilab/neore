import { readFileSync } from "node:fs";

export const loadIndex = (): { count: number; ids: number[] } =>
  JSON.parse(readFileSync(new URL("../data/index.json", import.meta.url), "utf8"));
