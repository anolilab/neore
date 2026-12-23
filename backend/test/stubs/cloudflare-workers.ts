/**
 * Test stub for the `cloudflare:workers` runtime module.
 *
 * `email/mailer.ts` and `lib/job-queue.ts` read their bindings off `env`, and
 * that module only exists inside workerd — Node cannot resolve the specifier at
 * all, so a static import of it fails every test that transitively reaches
 * either. Aliasing it here keeps the production code honest: the alternative
 * was a dynamic import with a swallowed error, which would hide a genuinely
 * missing binding at runtime as easily as it hides the test environment.
 *
 * No `EMAIL` binding on purpose: with `MAIL_FROM` and a Resend key the mailer
 * builds its Resend transport, and every send goes through `QUEUE_JOBS` below,
 * so nothing reaches the network.
 *
 * `QUEUE_JOBS` records what `lib/job-queue.ts:enqueueJob` sends, so a test can
 * assert that a job was enqueued (the queue analogue of the harness's
 * `scheduler.list()`). Import `jobsQueueMessages` from THIS file — the alias
 * resolves to the same module, so it is the same array — and clear it between
 * tests.
 */
export interface RecordedQueueMessage {
    body: { args?: Record<string, unknown>; functionPath: string; shardKey?: string };
    delaySeconds?: number;
}

export const jobsQueueMessages: RecordedQueueMessage[] = [];

const queue = {
    send: async (body: RecordedQueueMessage["body"], options?: { delaySeconds?: number }) => {
        jobsQueueMessages.push({ body, ...(options?.delaySeconds !== undefined && { delaySeconds: options.delaySeconds }) });
    },
    sendBatch: async (messages: Iterable<{ body: RecordedQueueMessage["body"] }>) => {
        for (const message of messages) {
            jobsQueueMessages.push({ body: message.body });
        }
    },
};

export const env: { EMAIL?: unknown; MAIL_FROM: string; PLUGINS_ALLOWED_USERS?: string; QUEUE_JOBS: unknown; QUEUE_SUB_AGENTS: unknown } = {
    MAIL_FROM: "Neore <noreply@neore.test>",
    // The plugin feature gate (`plugins/gate.ts`) is off when unset; on for everyone here so the plugin tests reach their code.
    PLUGINS_ALLOWED_USERS: "*",
    QUEUE_JOBS: queue,
    // Recorded with the jobs: a test reads what was enqueued by its `functionPath`.
    QUEUE_SUB_AGENTS: queue,
};

/**
 * `_generated/shardRegistry.ts` declares an RPC entrypoint class that extends this, so the module
 * must export one for the Worker entry (`src/server.ts`) to load under Node.
 */
export class WorkerEntrypoint<Environment = unknown> {
    public readonly ctx: unknown;

    public readonly env: Environment;

    public constructor(context: unknown, environment: Environment) {
        this.ctx = context;
        this.env = environment;
    }
}
