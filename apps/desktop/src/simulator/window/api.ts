import type { Frame, SimulatorView } from "../index";
import type { WindowStep } from "../window-input";

/** What the simulator window's preload exposes as `window.neoreSimulator`. */
export interface SimulatorApi {
    /** Does one thing on the device's screen. */
    act: (id: string, step: WindowStep) => Promise<void>;
    /** The screen now; `null` when there is none to show. */
    frame: (id: string) => Promise<Frame | null>;
    /** Keeps agents off the device, or lets them at it again. */
    hold: (id: string, isHeld: boolean) => Promise<void>;
    list: () => Promise<SimulatorView>;
    onChanged: (handler: () => void) => void;
    start: (id: string) => Promise<void>;
    stop: (id: string) => Promise<void>;
}
