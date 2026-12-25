/**
 * The device-call list in the settings: a sign-in that waits asks its computer again about every 20 seconds (`acp_auth_step`), and the rows are kept
 * for 30 days, so they would bury the calls a person made. A run of them in a row becomes one group; nothing is dropped, and a lone step stays a row.
 * The step's own input is cleared when it ends, so a wait cannot be told from a cancel or a sign-out: all of them are in the group.
 */
const SIGN_IN_STEP_TOOL = "acp_auth_step";

export type DeviceCallItem<Call> = { call: Call; kind: "call" } | { calls: Call[]; kind: "steps" };

export const groupSignInSteps = <Call extends { toolName: string }>(calls: ReadonlyArray<Call>): DeviceCallItem<Call>[] => {
    const items: DeviceCallItem<Call>[] = [];
    let run: Call[] = [];

    const flush = (): void => {
        if (run.length === 1) {
            items.push({ call: run[0] as Call, kind: "call" });
        } else if (run.length > 1) {
            items.push({ calls: run, kind: "steps" });
        }

        run = [];
    };

    for (const call of calls) {
        if (call.toolName === SIGN_IN_STEP_TOOL) {
            run.push(call);
        } else {
            flush();
            items.push({ call, kind: "call" });
        }
    }

    flush();

    return items;
};
