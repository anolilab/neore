// @ts-nocheck: a build script for a data file, run by hand with node.
// Writes retrieval-eval-rerank.json: for each question of the eval, the text scored and the reranker's score of each row
// it would send the reranker (`RERANK_CANDIDATES`), keyed by the row's text, so a question or row reworded since reads
// as unscored. With `REPO` the repository's absolute path, the eval writes those rows when asked:
//   cd "$REPO/backend" && MEMORY_EVAL_RERANK_DUMP=/tmp/rerank-dump.json npx vitest run lunora/memory/retrieval-eval.test.ts
// then copy this script into a directory outside the repository that has `@huggingface/transformers` installed (node
// resolves the import from the script's own place), and run the copy there; it fetches the production model,
// `@cf/baai/bge-reranker-base`, as its fp32 ONNX export:
//   cp "$REPO/backend/lunora/memory/__fixtures__/score-reranker.mjs" "$SCORER_DIR" && cd "$SCORER_DIR"
//   node score-reranker.mjs /tmp/rerank-dump.json "$REPO/backend/lunora/memory/__fixtures__/retrieval-eval-rerank.json"
// and `cd "$REPO" && npx oxfmt backend/lunora/memory/__fixtures__`, as for the fixture.
import { readFileSync, writeFileSync } from "node:fs";

// eslint-disable-next-line import/no-unresolved, import/no-extraneous-dependencies, n/no-missing-import -- installed by whoever regenerates the scores, never by the repository
import { AutoModelForSequenceClassification, AutoTokenizer } from "@huggingface/transformers";

const [dumpPath, out] = process.argv.slice(2);
const dump = JSON.parse(readFileSync(dumpPath, "utf8"));
const tokenizer = await AutoTokenizer.from_pretrained("Xenova/bge-reranker-base");
const model = await AutoModelForSequenceClassification.from_pretrained("Xenova/bge-reranker-base", { dtype: "fp32" });
const scored = {};

for (const [id, { docs, query }] of Object.entries(dump)) {
    if (docs.length === 0) continue;
    const inputs = tokenizer(
        docs.map(() => query),
        { padding: true, text_pair: docs.map((doc) => doc.text), truncation: true },
    );
    const { logits } = await model(inputs);
    scored[id] = { query, scores: Object.fromEntries(logits.tolist().map(([score], k) => [docs[k].text, Math.round(score * 10_000) / 10_000])) };
}

writeFileSync(out, `${JSON.stringify(scored)}\n`);
