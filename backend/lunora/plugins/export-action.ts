/**
 * The plugin export: the same file as a bundle export, and a selection that is exactly one installed plugin's unedited children is
 * written as that plugin's own file (`bundle: 2` with the plugin header). The ordinary bundle export never is one, as the bundle
 * import refuses a plugin file.
 */
import { authAction, rateLimit } from "../lib/crpc";
import { exportInput, exportOutput, runBundleExport } from "../skills/bundle";

export const exportPlugin = authAction
    .use(rateLimit("skills/bundle"))
    .input(exportInput)
    .output(exportOutput)
    .action(async ({ args, ctx }) => await runBundleExport(ctx, args, true));
