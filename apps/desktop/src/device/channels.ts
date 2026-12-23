/**
 * IPC channel names for device execution. Shared by `index.ts` (the main
 * process), the site preload (relay channels) and the local window's preload.
 *
 * The site may invoke only `DEVICE_CHANNEL` and receive `DEVICE_CHANNEL.progress`
 * and `.changed`. `LOCAL_CHANNEL` and `LOCAL_EVENT` belong to the device window
 * alone; `index.ts` refuses them from any other sender.
 */

export const DEVICE_CHANNEL = {
    browseMachineFolders: "neore:device:browse-machine-folders",
    changed: "neore:device:changed",
    connectAddProjectMachine: "neore:device:connect-add-project-machine",
    createMachineFolder: "neore:device:create-machine-folder",
    execute: "neore:device:execute",
    hostConnect: "neore:device:host-connect",
    hostDisconnect: "neore:device:host-disconnect",
    /** The page's own question to this computer about the files of an open thread, not a signed call: see `host-files/index.ts`. */
    hostFiles: "neore:device:host-files",
    hostPair: "neore:device:host-pair",
    hostProbe: "neore:device:host-probe",
    listAddProjectMachines: "neore:device:list-add-project-machines",
    manifest: "neore:device:manifest",
    /** The page's own question to this computer, not a signed device call: see `mcp-import.ts`. */
    mcpImport: "neore:device:mcp-import",
    openSettings: "neore:device:open-settings",
    pair: "neore:device:pair",
    progress: "neore:device:progress",
    shareMachineFolder: "neore:device:share-machine-folder",
    status: "neore:device:status",
    /** The page saw this computer removed on the web: background commands stop. */
    stopShellJobs: "neore:device:stop-shell-jobs",
} as const;

export const LOCAL_CHANNEL = {
    acpCancel: "neore:device-local:acp-cancel",
    acpClose: "neore:device-local:acp-close",
    acpForget: "neore:device-local:acp-forget",
    acpHookRun: "neore:device-local:acp-hook-run",
    acpHooks: "neore:device-local:acp-hooks",
    acpHooksApprove: "neore:device-local:acp-hooks-approve",
    acpHooksRevoke: "neore:device-local:acp-hooks-revoke",
    acpImport: "neore:device-local:acp-import",
    acpImportList: "neore:device-local:acp-import-list",
    acpPermissionAnswer: "neore:device-local:acp-permission-answer",
    acpPermissionAnswerBatch: "neore:device-local:acp-permission-answer-batch",
    acpPermissionDecline: "neore:device-local:acp-permission-decline",
    acpPermissions: "neore:device-local:acp-permissions",
    acpPorts: "neore:device-local:acp-ports",
    acpPortStop: "neore:device-local:acp-port-stop",
    acpPreviewClose: "neore:device-local:acp-preview-close",
    acpPreviewOpen: "neore:device-local:acp-preview-open",
    acpProbe: "neore:device-local:acp-probe",
    acpRegistryInstall: "neore:device-local:acp-registry-install",
    acpRegistrySearch: "neore:device-local:acp-registry-search",
    acpReports: "neore:device-local:acp-reports",
    acpSend: "neore:device-local:acp-send",
    acpSession: "neore:device-local:acp-session",
    acpSessions: "neore:device-local:acp-sessions",
    acpSignInAttempts: "neore:device-local:acp-sign-in-attempts",
    acpSignInCancel: "neore:device-local:acp-sign-in-cancel",
    acpSignInOpen: "neore:device-local:acp-sign-in-open",
    acpSignInStart: "neore:device-local:acp-sign-in-start",
    acpSignInStatus: "neore:device-local:acp-sign-in-status",
    acpSignOut: "neore:device-local:acp-sign-out",
    acpStart: "neore:device-local:acp-start",
    acpUpdate: "neore:device-local:acp-update",
    acpView: "neore:device-local:acp-view",
    acpWorktreeCleanup: "neore:device-local:acp-worktree-cleanup",
    acpWorktreeCommitRemove: "neore:device-local:acp-worktree-commit-remove",
    acpWorktreeKeep: "neore:device-local:acp-worktree-keep",
    acpWorktreeOpen: "neore:device-local:acp-worktree-open",
    acpWorktreeRemove: "neore:device-local:acp-worktree-remove",
    acpWorktreeRunCleanup: "neore:device-local:acp-worktree-run-cleanup",
    auditTail: "neore:device-local:audit-tail",
    checkpointsDelete: "neore:device-local:checkpoints-delete",
    checkpointsInterrupted: "neore:device-local:checkpoints-interrupted",
    checkpointsResume: "neore:device-local:checkpoints-resume",
    checkpointsTooLarge: "neore:device-local:checkpoints-too-large",
    confirm: "neore:device-local:confirm",
    copyDiagnostics: "neore:device-local:copy-diagnostics",
    hostAcpUpdate: "neore:device-local:host-acp-update",
    hostConnect: "neore:device-local:host-connect",
    hostDisconnect: "neore:device-local:host-disconnect",
    hostDownload: "neore:device-local:host-download",
    hostFileRead: "neore:device-local:host-file-read",
    hostFilesLast: "neore:device-local:host-files-last",
    hostFilesList: "neore:device-local:host-files-list",
    hostForgetKey: "neore:device-local:host-forget-key",
    hostRemove: "neore:device-local:host-remove",
    hostUpgrade: "neore:device-local:host-upgrade",
    mcpCommandsAdd: "neore:device-local:mcp-commands-add",
    mcpCommandsCancel: "neore:device-local:mcp-commands-cancel",
    mcpCommandsCurrent: "neore:device-local:mcp-commands-current",
    mcpCommandsStart: "neore:device-local:mcp-commands-start",
    mcpImportCancel: "neore:device-local:mcp-import-cancel",
    mcpImportCurrent: "neore:device-local:mcp-import-current",
    mcpImportSend: "neore:device-local:mcp-import-send",
    openHostTerminal: "neore:device-local:open-host-terminal",
    openTerminal: "neore:device-local:open-terminal",
    pickFolder: "neore:device-local:pick-folder",
    promptAnswer: "neore:device-local:prompt-answer",
    promptCurrent: "neore:device-local:prompt-current",
    promptSecret: "neore:device-local:prompt-secret",
    settingsGet: "neore:device-local:settings-get",
    settingsUpdate: "neore:device-local:settings-update",
    terminalAvailability: "neore:device-local:terminal-availability",
    terminalSshAvailability: "neore:device-local:terminal-ssh-availability",
} as const;

/** Main → device window: a prompt was queued, read `promptCurrent` again; the engine's state changed, read `settingsGet`. */
export const LOCAL_EVENT = {
    /** A coding-agent session changed: read the sessions again. */
    acp: "neore:device-local:acp",
    changed: "neore:device-local:changed",
    /** A review of servers found in other tools' config files is waiting: read `mcpImportCurrent`. */
    mcpImport: "neore:device-local:mcp-import",
    prompt: "neore:device-local:prompt",
} as const;
