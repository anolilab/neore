// Keeps one line in every `n` for each rule: a rule with `sample: 10` forwards its 1st, 11th, 21st ... matching line.
export class Sampler {
    private readonly everies: number[];
    private readonly seen: number[];

    constructor(everies: number[]) {
        this.everies = everies;
        this.seen = everies.map(() => 0);
    }

    keep(rule: number): boolean {
        const every = this.everies[rule];
        // TODO: count the line and decide
    }
}
