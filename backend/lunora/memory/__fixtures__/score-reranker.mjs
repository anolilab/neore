// @ts-nocheck: a build script for a data file, run by hand with node.
// Writes retrieval-eval-rerank.json: the reranker's score for each question of the eval and each row it would send the
// reranker (`RERANK_CANDIDATES`). The eval writes those rows when asked:
//   cd backend && MEMORY_EVAL_RERANK_DUMP=/tmp/rerank-dump.json npx vitest run lunora/memory/retrieval-eval.test.ts
// then, from a directory outside the repository with `@huggingface/transformers` installed (the production model,
// `@cf/baai/bge-reranker-base`, as its fp32 ONNX export):
//   node /path/to/score-reranker.mjs /tmp/rerank-dump.json backend/lunora/memory/__fixtures__/retrieval-eval-rerank.json
import { readFileSync, writeFileSync } from "node:fs";

// eslint-disable-next-line import/no-unresolved, import/no-extraneous-dependencies, n/no-missing-import -- installed by whoever regenerates the scores, never by the repository
import { AutoModelForSequenceClassification, AutoTokenizer } from "@huggingface/transformers";

const [dumpPath, out] = process.argv.slice(2);
const dump = JSON.parse(readFileSync(dumpPath, "utf8"));
const tokenizer = await AutoTokenizer.from_pretrained("Xenova/bge-reranker-base");
const model = await AutoModelForSequenceClassification.from_pretrained("Xenova/bge-reranker-base", { dtype: "fp32" });
const lines = [];

for (const [id, { docs, query }] of Object.entries(dump)) {
    if (docs.length === 0) continue;
    const inputs = tokenizer(
        docs.map(() => query),
        { padding: true, text_pair: docs.map((doc) => doc.text), truncation: true },
    );
    const { logits } = await model(inputs);
    const scores = Object.fromEntries(logits.tolist().map(([score], k) => [docs[k].id, Math.round(score * 1000) / 1000]));

    lines.push(`  ${JSON.stringify(id)}: ${JSON.stringify(scores)}`);
}

// One question per line keeps the diff of a regenerated file reviewable.
writeFileSync(out, `{\n${lines.join(",\n")}\n}\n`);
