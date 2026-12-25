/** The simulators and emulators of this computer, of both kinds, behind one list. Nothing runs until somebody asks. */
import type { Device, DeviceDriver, DeviceList, DeviceStep, Picture, Place, ScreenElement, ScreenSize } from "./devices.js";
import { SimulatorError } from "./simulator-error.js";

export class Simulators {
    /** One picture of a device at a time: whoever asks meanwhile gets the same one. */
    private readonly pictures = new Map<string, Promise<Picture>>();

    public constructor(private readonly drivers: Readonly<Record<Device["kind"], DeviceDriver>>) {}

    /** Reads both lists anew. One that fails is a note, and does not hide the other. */
    public async list(): Promise<DeviceList> {
        const lists = await Promise.all(
            Object.values(this.drivers).map(async (driver): Promise<DeviceList> => {
                try {
                    return await driver.list();
                } catch (error) {
                    return { devices: [], notes: [error instanceof SimulatorError ? error.message : "The devices could not be listed."] };
                }
            }),
        );

        return { devices: lists.flatMap(({ devices }) => devices), notes: lists.flatMap(({ notes }) => notes) };
    }

    /** The device with this id, from a list read now. An id is never used for anything but this look-up. */
    public async find(id: unknown): Promise<Device> {
        const { devices } = await this.list();
        const device = devices.find((candidate) => candidate.id === id);

        if (device === undefined) {
            throw new SimulatorError("There is no such device now. List them again.");
        }

        return device;
    }

    public async running(id: unknown): Promise<Device> {
        const device = await this.find(id);

        if (device.state !== "running") {
            throw new SimulatorError("That device is not running. The user can start it in Neore's simulator window.");
        }

        return device;
    }

    /** For the window, which only wants to see the device. */
    public async picture(device: Device): Promise<Picture> {
        const pending = this.pictures.get(device.id);

        if (pending !== undefined) {
            return await pending;
        }

        const taking = this.drivers[device.kind].picture(device);

        this.pictures.set(device.id, taking);

        try {
            return await taking;
        } finally {
            this.pictures.delete(device.id);
        }
    }

    /** For an agent: taken after what it did, and not one the window began before. */
    public async freshPicture(device: Device, signal: AbortSignal): Promise<Picture> {
        return await this.drivers[device.kind].picture(device, signal);
    }

    public async holdsApp(device: Device, build: string, app: string, signal?: AbortSignal): Promise<boolean> {
        return await this.drivers[device.kind].holdsApp(build, app, signal);
    }

    public requireBuild(device: Device, build: string): void {
        this.drivers[device.kind].requireBuild(build);
    }

    public async act(device: Device, step: DeviceStep, signal?: AbortSignal): Promise<void> {
        await this.drivers[device.kind].act(device, step, signal);
    }

    public async elementsAt(device: Device, places: Place[], screen: ScreenSize, signal?: AbortSignal): Promise<(ScreenElement | undefined)[]> {
        return await this.drivers[device.kind].elementsAt(device, places, screen, signal);
    }

    public async install(device: Device, build: string, signal?: AbortSignal): Promise<void> {
        await this.drivers[device.kind].install(device, build, signal);
    }

    public async launch(device: Device, app: string, signal?: AbortSignal): Promise<void> {
        await this.drivers[device.kind].launch(device, app, signal);
    }

    public async start(device: Device): Promise<void> {
        await this.drivers[device.kind].start(device);
    }

    public async stop(device: Device): Promise<void> {
        await this.drivers[device.kind].stop(device);
    }
}
