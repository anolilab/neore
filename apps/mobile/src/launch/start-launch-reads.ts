import { launchReads } from "./phone-launch-reads";

// The first import of `index.ts`: the keychain and the database work on the phone's own threads while the rest of the bundle loads.
launchReads.start();
