/**
 * What a simulator call answers (`apps/desktop/src/simulator/agent-simulators.ts`): JSON with words and, after most calls, a picture of the
 * screen. It is signed by the computer and still not trusted: only a JPEG in plain base64 is taken for a picture.
 */
export interface SimulatorOutput {
    screenshot?: string;
    screenshotFormat?: "jpeg";
    text: string;
}

/** How the base64 of every JPEG begins. */
const JPEG = /^\/9j\/[\d+/A-Za-z]+={0,2}$/u;

const parse = (output: string): unknown => {
    try {
        return JSON.parse(output);
    } catch {
        return undefined;
    }
};

export const parseSimulatorOutput = (output: string): SimulatorOutput => {
    const { screenshot, text } = (parse(output) ?? {}) as { screenshot?: unknown; text?: unknown };

    return {
        text: typeof text === "string" ? text : "",
        ...(typeof screenshot === "string" && JPEG.test(screenshot) && { screenshot, screenshotFormat: "jpeg" as const }),
    };
};

export const isSimulatorTool = (toolName: string): boolean => toolName.startsWith("simulator_");
