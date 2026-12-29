import { requireNativeModule } from "expo";

/**
 * The path of the folder for what exists on this phone alone (`modules/no-backup-folder`): the system never empties it, unlike the cache
 * directory, and it is marked to stay out of iCloud and Android backups. The module is looked up on use, so a build without it still starts.
 */
export const noBackupFolder = async (): Promise<string> => await requireNativeModule<{ getPath: () => Promise<string> }>("NoBackupFolder").getPath();
