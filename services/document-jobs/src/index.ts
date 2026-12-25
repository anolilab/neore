import type { Env } from "./env";
import { handle } from "./router";

export { ExtractionJob, LocalExtractionJob } from "./extraction-job";

export default {
    fetch: (request: Request, env: Env): Promise<Response> => handle(request, env),
} satisfies ExportedHandler<Env>;
