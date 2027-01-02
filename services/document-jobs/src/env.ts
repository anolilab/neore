import type { ExtractionJob, LocalExtractionJob } from "./extraction-job";
import type { ExtractionMessage } from "./messages";

/** The Worker's and the Durable Object's bindings. Names match `alchemy.run.ts` and `wrangler.jsonc`. */
export interface Env {
    /**
     * Local development only: the base URL of a native server run by hand (`docker run`, or `cargo run --features native`).
     * Set, the Durable Object sends to it instead of to its container. Never bound by the deploy.
     */
    DOC_PARSER_DEV_URL?: string;
    /** The queue the backend reads progress from. */
    DOCUMENT_EXTRACTIONS: Queue<ExtractionMessage>;
    /** `development` under `wrangler dev` only (`wrangler.jsonc`), never bound by the deploy. Allows the un-pinned job object in `router.ts`. */
    ENVIRONMENT?: string;
    ExtractionJob: DurableObjectNamespace<ExtractionJob | LocalExtractionJob>;
    /** The backend's file bucket: the document is read from it, and the text is written back under `extracted/`. */
    FILES: R2Bucket;
    /** The shared secret every call must carry in `x-internal-secret`. Unset, every call is refused. */
    INTERNAL_SECRET?: string;
}
