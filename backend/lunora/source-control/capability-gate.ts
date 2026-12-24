/**
 * The gate every host write runs first: the driver must DECLARE the capability, or the
 * procedure refuses before any token is read. A client that skips the UI's gating still
 * cannot reach a host call the driver never offered.
 */
import { LunoraError } from "lunorash/server";

import type { HostCapabilityKey } from "./capabilities";
import { isHostCapabilityAvailable } from "./capabilities";
import type { HostDriver } from "./driver";

export const requireCapability = (driver: HostDriver, key: HostCapabilityKey): void => {
    if (!isHostCapabilityAvailable(driver.view.capabilities, key)) {
        throw new LunoraError("BAD_REQUEST", "This host does not offer that");
    }
};
