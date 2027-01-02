/**
 * The one sentence the agent is told after the person put files back from a checkpoint. The agent keeps its memory of the turns after that point
 * (the restore is files only), so its next prompt carries this, once per restore, ahead of the person's words and never saved as part of them. One fixed
 * string: no path, no file name, nothing from the restore. `restore-result.test.ts` pins its text, because it reaches a model.
 */
export const RESTORE_NOTICE =
    "Note from the app: the person put files of the working folder, or single changes in them, back to an earlier state, outside this conversation. Files may differ from what you remember; read a file again before relying on it.";
