import { File, Paths } from "expo-file-system";

/** A record kept as an empty file in the document folder, which is deleted with the app: the Keychain survives it. */
const fileFlag = (name: string) => {
    const file = (): File => new File(Paths.document, name);

    return {
        create: (): void => {
            const flag = file();

            if (!flag.exists) {
                flag.create();
            }
        },
        exists: (): boolean => file().exists,
        remove: (): void => {
            const flag = file();

            if (flag.exists) {
                flag.delete();
            }
        },
    };
};

/**
 * Records an opt-out whose saved choice has not been written. The Keychain holds the saved choice and survives the app,
 * so a launch that finds this file must not trust the saved "on".
 */
export const revocationFlag = fileFlag("crash-reports-revoked");

/** Records that no organization of the signed-in person has turned telemetry off, as the server last said (`holdCrashReports`). */
export const organizationClearanceFlag = fileFlag("crash-reports-organizations-clear");
