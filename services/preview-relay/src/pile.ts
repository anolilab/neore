import { INITIAL_CREDIT } from "@neore/preview-wire/frames";

/** Bytes that wait for a viewer, in one piece however small the frames were that brought them. Never more than the window. */
export class Pile {
    private bytes = new Uint8Array(1024);

    private length = 0;

    public get isEmpty(): boolean {
        return this.length === 0;
    }

    public add(more: Uint8Array): void {
        const needed = this.length + more.length;

        if (needed > this.bytes.length) {
            const larger = new Uint8Array(Math.max(needed, Math.min(this.bytes.length * 2, INITIAL_CREDIT)));

            larger.set(this.bytes.subarray(0, this.length));
            this.bytes = larger;
        }

        this.bytes.set(more, this.length);
        this.length = needed;
    }

    /** Everything in it. It is empty then. */
    public take(): Uint8Array {
        const taken = this.bytes.subarray(0, this.length);

        this.bytes = new Uint8Array(1024);
        this.length = 0;

        return taken;
    }
}
