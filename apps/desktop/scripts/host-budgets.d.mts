export type Metric = "idleRssBytes" | "initializeMs" | "sizeBytes";
export type Measured = Partial<Record<Metric, number>>;
export type Budgets = Partial<Record<Metric, number>>;
export interface Result {
    budget: number | undefined;
    metric: Metric;
    status: "ok" | "over" | "report";
    value: number;
}

export const METRICS: readonly Metric[];
export function parseBudgets(text: string): Record<string, Budgets>;
export function median(values: readonly number[]): number;
export function parseProcStatusRss(text: string): number;
export function parsePsRss(text: string): number;
export function parseWorkingSet(text: string): number;
export function residentBytes(pid: number, platform?: string, timeoutMs?: number): number;
export function compare(measured: Measured, budgets?: Budgets): Result[];
export function formatReport(target: string, results: readonly Result[]): string;
export function measure(binary: string, options?: { idleMs?: number; runs?: number; sizeOnly?: boolean }): Promise<Measured>;
export function hasRuntimeBudget(budgets?: Budgets): boolean;
export function measureForBudgets(
    binary: string,
    options: { idleMs?: number; runs?: number; sizeOnly?: boolean },
    budgets?: Budgets,
    warn?: (message: string) => void,
): Promise<Measured>;
