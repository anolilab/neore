// Apart from `validators.ts`, so a module the web app or the CLI bundles reads the bounds without the server's validators.

/**
 * Length caps for string arguments of client-reachable procedures:
 * `v.string().max(MAX_LENGTH.short)`. They bound what one request can make the
 * server store or process. Each sits well above what a legitimate client sends,
 * so none of them is a product limit.
 *
 * - `id`: row and user ids (a row id is a 36-character UUID, a better-auth id 32).
 * - `cursor`: opaque pagination cursors the server handed out.
 * - `short`: names, titles, slugs, model ids, emails, tags, languages.
 * - `key`: storage keys and relative paths (`vault/<user>/<uuid>/<file name>`).
 * - `url`: URLs and icons.
 * - `long`: descriptions, notes, search queries, settings blobs.
 * - `text`: prompts, instructions, eval inputs, variables. The public API caps
 *   a prompt at 100,000 characters; this is twice that.
 * - `document`: whole documents (page and artifact content, slide HTML,
 *   imported files). A Durable Object's SQLite row holds at most 2 MB, so
 *   nothing longer could be stored anyway.
 *
 * Any field that can carry a data URL, base64, serialized JSON/CSV, code, SVG
 * or HTML takes `document`, whatever its name: an organization `logo` (the web
 * uploads it as base64), instructions, system prompts, memory text, variable
 * values, import payloads.
 *
 * Write the cap INLINE in `.input({...})`: the advisor's `unbounded_string_arg`
 * reads only the syntax there. (The caps also once kept the advisor's finding
 * count under a TS2590 limit in the generated `shard.ts`; that is fixed since
 * `@lunora/codegen@alpha.214`, anolilab/lunora#823, so they are input bounds
 * only.)
 */
export const MAX_LENGTH = {
    cursor: 8192,
    document: 2_000_000,
    id: 128,
    key: 1024,
    long: 10_000,
    short: 500,
    text: 200_000,
    url: 8192,
} as const;
