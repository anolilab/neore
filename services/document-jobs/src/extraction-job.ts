/* eslint-disable max-classes-per-file -- the two Durable Objects share one runner factory and one set of types */
import { Container } from "@cloudflare/containers";
import { DurableObject } from "cloudflare:workers";

import { CONTAINER_PORT, WATCHDOG_SECONDS } from "./constants";
import type { Env } from "./env";
import type { JobSpec, JobStatus } from "./messages";
import type { BeginResult } from "./runner";
import { JobRunner } from "./runner";
import type { ContainerHooks, Placement } from "./transport";
import { CONTAINER_ORIGIN, readPlacement, resolveContainer } from "./transport";

type State = ConstructorParameters<typeof Container>[0];

const LOCAL_ONLY = "This object has no container: set DOC_PARSER_DEV_URL";

/** The run, wired to one Durable Object's storage, queue and R2 binding. `schedule` sets the watchdog; `cancelSchedule` clears it. */
const createRunner = (ctx: State, env: Env, container: ContainerHooks, schedule: { arm: () => Promise<void>; disarm: () => Promise<void> }): JobRunner =>
    new JobRunner({
        ...schedule,
        container: resolveContainer(env.DOC_PARSER_DEV_URL, container),
        files: env.FILES,
        log: (message, detail) => {
            // eslint-disable-next-line no-console -- Workers Logs reads the console
            console.warn(`[extraction-job] ${message}`, detail instanceof Error ? detail.message : detail);
        },
        now: () => Date.now(),
        queue: { send: (message) => env.DOCUMENT_EXTRACTIONS.send(message) },
        sleep: (ms) =>
            new Promise((resolve) => {
                setTimeout(resolve, ms);
            }),
        spawn: (work) => {
            ctx.waitUntil(work);
        },
        store: {
            get: <T>(key: string) => ctx.storage.get<T>(key),
            put: (key, value) => ctx.storage.put(key, value),
        },
    });

/**
 * One document extraction: a Durable Object named by the job id, with its own container instance (one job per instance,
 * so no two files share a process, memory or disk). The container has no route and no internet; this object is the only
 * way in, and the front Worker (`router.ts`) is the only way to this object.
 *
 * Why the run lives here and not in the request: the backend calls `POST /jobs` and goes away. The run is started with
 * `ctx.waitUntil` (a request-bound run would end with the caller). `waitUntil` does not keep an object in memory, and the
 * `durable_object_io_tasks_prevent_eviction` flag holds pending I/O for 15 minutes at most, so neither carries a job of up
 * to two hours. What does is the alarm loop `@cloudflare/containers` runs while its container is up, together with the
 * watchdog schedule set here, which starts the run again from the last stored slice when the object was evicted anyway.
 */
export class ExtractionJob extends Container<Env> {
    readonly #runner: JobRunner;

    public override defaultPort = CONTAINER_PORT;

    /** The container stops after this long with no request in flight; a stream being read counts as one. */
    public override sleepAfter = "2m";

    /** The native server needs nothing from outside, and holds nothing worth leaking. */
    public override enableInternet = false;

    public constructor(ctx: State, env: Env) {
        super(ctx, env);

        this.#runner = createRunner(
            ctx,
            env,
            {
                destroy: () => this.destroy(),
                fetch: (url, init) => this.containerFetch(url, init),
                stop: () => this.stop(),
            },
            {
                arm: async () => {
                    this.deleteSchedules("watchdog");
                    await this.schedule(WATCHDOG_SECONDS, "watchdog");
                },
                disarm: async () => {
                    this.deleteSchedules("watchdog");
                },
            },
        );
    }

    /** Nothing is proxied to the container: its port is not an API of this Worker. */
    public override fetch(): Promise<Response> {
        return Promise.resolve(new Response("Not found", { status: 404 }));
    }

    public begin(spec: JobSpec): Promise<BeginResult> {
        return this.#runner.begin(spec);
    }

    public getStatus(): Promise<JobStatus | undefined> {
        return this.#runner.status();
    }

    public cancelJob(): Promise<JobStatus | undefined> {
        return this.#runner.cancel();
    }

    /**
     * The staging placement probe (`GET /placement`, see the README's "Location"): starts this object's container, asks its `/health`
     * where it runs, and lets it sleep soon. Only the probe's own object (named `placement:probe`, which is not a valid job id) calls this, so the short `sleepAfter` touches no job.
     */
    public async probePlacement(): Promise<Placement> {
        this.sleepAfter = "30s";
        await this.startAndWaitForPorts();

        return readPlacement({ fetch: (path) => this.containerFetch(`${CONTAINER_ORIGIN}${path}`) }, this.ctx.id.toString());
    }

    /** Called by the schedule `arm` sets; public because `Container.schedule` calls it by name. */
    public watchdog(): Promise<void> {
        return this.#runner.watchdog();
    }
}

/**
 * The same job with no container, for `wrangler dev` without Docker: it always sends to `DOC_PARSER_DEV_URL`. The
 * `Container` base class throws in its constructor when the runtime has no container for the class, which is what
 * `wrangler dev --enable-containers=false` gives, so local development binds this class instead (`wrangler.jsonc`).
 * Never deployed.
 */
export class LocalExtractionJob extends DurableObject<Env> {
    readonly #runner: JobRunner;

    public constructor(ctx: State, env: Env) {
        super(ctx, env);

        const unavailable = (): never => {
            throw new Error(LOCAL_ONLY);
        };

        this.#runner = createRunner(
            ctx,
            env,
            { destroy: unavailable, fetch: unavailable, stop: unavailable },
            {
                arm: () => ctx.storage.setAlarm(Date.now() + WATCHDOG_SECONDS * 1000),
                disarm: () => ctx.storage.deleteAlarm(),
            },
        );
    }

    public begin(spec: JobSpec): Promise<BeginResult> {
        return this.#runner.begin(spec);
    }

    public getStatus(): Promise<JobStatus | undefined> {
        return this.#runner.status();
    }

    public cancelJob(): Promise<JobStatus | undefined> {
        return this.#runner.cancel();
    }

    public probePlacement(): Promise<Placement> {
        return Promise.reject(new Error(LOCAL_ONLY));
    }

    public override alarm(): Promise<void> {
        return this.#runner.watchdog();
    }
}
