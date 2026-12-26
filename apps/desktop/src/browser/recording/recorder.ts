/**
 * Records what an agent does in the browser panel, for the person to look at later: a picture of the page after each step, where it clicked, and the step in
 * our words. Off until the person switches it on in the device window.
 *
 * A picture is painted over where a field holds a secret, or what the person typed, before it is kept anywhere, this process's list included. A page that
 * will not hold still for that gives no picture. What a page itself writes in its text cannot be told apart from the rest of it.
 */
import { guarded } from "../../guarded.js";
import type { AgentTab } from "../agent/agent-browser.js";
import type { Picture } from "../agent/driver.js";
import type { RecordedMoment, Recording } from "./store.js";

/** A recording ends when the agent has done nothing in the tab for this long, and at this many pictures or bytes. */
export const PAUSE_MS = 2 * 60_000;
export const MAX_PICTURES = 120;
const MAX_BYTES = 40 * 1024 * 1024;

export interface RecorderDependencies {
    /** Paints over the covered places and makes a small picture of the rest. */
    develop: (picture: Picture) => Buffer;
    isOn: () => boolean;
    keep: (recording: Omit<Recording, "id" | "moments">, pictures: ReadonlyArray<Buffer>) => Promise<unknown>;
    log: (message: string) => void;
    now: () => number;
    onKept: () => void;
}

interface Running {
    agent: string;
    at: number;
    bytes: number;
    pictures: Buffer[];
    profile: string;
    steps: RecordedMoment[];
    timer?: ReturnType<typeof setTimeout>;
}

export class Recorder {
    /** By the tab. */
    private readonly running = new Map<string, Running>();

    public constructor(private readonly dependencies: RecorderDependencies) {}

    public async note({ agent, caption, profile, tab }: { agent: string; caption: string; profile: string; tab: AgentTab }): Promise<boolean> {
        if (!this.dependencies.isOn()) {
            return true;
        }

        const click = tab.driver.takeClick();
        const picture = await tab.driver.picture();

        // Switched off, or given to the person, while it was made.
        if (picture === undefined || !this.dependencies.isOn()) {
            return false;
        }

        const developed = this.dependencies.develop(picture);
        const recording = this.of(tab.id, agent, profile);

        recording.steps.push({
            at: this.dependencies.now() - recording.at,
            caption,
            height: picture.height,
            width: picture.width,
            ...click !== undefined && { click },
        });
        recording.pictures.push(developed);
        recording.bytes += developed.length;
        clearTimeout(recording.timer);

        if (recording.pictures.length >= MAX_PICTURES || recording.bytes >= MAX_BYTES) {
            await this.end(tab.id);
        } else {
            recording.timer = setTimeout(
                guarded(async () => {
                    await this.end(tab.id);
                }),
                PAUSE_MS,
            );
            recording.timer.unref();
        }

        return true;
    }

    /** The tab is closed, or the agent is done with it: what there is, is kept. */
    public async end(tab: string): Promise<void> {
        const recording = this.running.get(tab);

        if (recording === undefined) {
            return;
        }

        const { agent, at, pictures, profile, steps, timer } = recording;

        this.running.delete(tab);
        clearTimeout(timer);

        try {
            await this.dependencies.keep({ agent, at, profile, steps }, pictures);
            this.dependencies.onKept();
        } catch {
            this.dependencies.log("[browser] a recording could not be kept");
        }
    }

    public async endAll(): Promise<void> {
        await Promise.all(Array.from(this.running.keys(), async (tab) => await this.end(tab)));
    }

    /** Forgets what is being recorded, of one profile or altogether, and keeps none of it. */
    public drop(profile?: string): void {
        for (const [tab, recording] of this.running) {
            if (!(profile === undefined || recording.profile === profile)) {
                continue;
            }

            clearTimeout(recording.timer);
            this.running.delete(tab);
        }
    }

    private of(tab: string, agent: string, profile: string): Running {
        const known = this.running.get(tab);

        // A chat's tab can be given to another agent.
        if (known?.profile === profile) {
            return known;
        }

        const begun: Running = { agent, at: this.dependencies.now(), bytes: 0, pictures: [], profile, steps: [] };

        if (known !== undefined) {
            void this.end(tab);
        }

        this.running.set(tab, begun);

        return begun;
    }
}
