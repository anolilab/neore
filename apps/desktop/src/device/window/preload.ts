/**
 * Preload of the LOCAL device window only (the site's preload never sees it).
 * It exposes the approval and settings commands and nothing else. Sandboxed:
 * only `electron` and the built-ins can be required, so `scripts/build.mjs`
 * bundles this to one CJS file.
 */
import { contextBridge, ipcRenderer } from "electron";

import { INFERENCE_CHANGED, INFERENCE_CHANNEL } from "../../inference/channels";
import { LOCAL_CHANNEL, LOCAL_EVENT } from "../channels";
import type { DeviceWindowApi } from "./api";

const api: DeviceWindowApi = {
    acpCancel: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpCancel, sessionId),
    acpClose: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpClose, sessionId),
    acpForget: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpForget, sessionId),
    acpHookRun: (sessionId, hookId, hash) => ipcRenderer.invoke(LOCAL_CHANNEL.acpHookRun, sessionId, hookId, hash),
    acpHooks: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpHooks, sessionId),
    acpHooksApprove: (sessionId, hash) => ipcRenderer.invoke(LOCAL_CHANNEL.acpHooksApprove, sessionId, hash),
    acpHooksRevoke: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpHooksRevoke, sessionId),
    acpImport: (agentKey, folder, nativeSessionId, title) => ipcRenderer.invoke(LOCAL_CHANNEL.acpImport, agentKey, folder, nativeSessionId, title),
    acpImportList: (agentKey, folder) => ipcRenderer.invoke(LOCAL_CHANNEL.acpImportList, agentKey, folder),
    acpPermissionAnswer: (id, optionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpPermissionAnswer, id, optionId),
    acpPermissionAnswerBatch: (ids) => ipcRenderer.invoke(LOCAL_CHANNEL.acpPermissionAnswerBatch, ids),
    acpPermissionDecline: (id) => ipcRenderer.invoke(LOCAL_CHANNEL.acpPermissionDecline, id),
    acpPermissions: () => ipcRenderer.invoke(LOCAL_CHANNEL.acpPermissions),
    acpPorts: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpPorts, sessionId),
    acpPortStop: (sessionId, target) => ipcRenderer.invoke(LOCAL_CHANNEL.acpPortStop, sessionId, target.pid, target.startedAt, target.name),
    acpPreviewClose: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpPreviewClose, sessionId),
    acpPreviewOpen: (sessionId, request) => ipcRenderer.invoke(LOCAL_CHANNEL.acpPreviewOpen, sessionId, request.pid, request.startedAt, request.name, request.port),
    acpPreviewShare: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpPreviewShare, sessionId),
    acpPreviewShareOffered: () => ipcRenderer.invoke(LOCAL_CHANNEL.acpPreviewShareOffered),
    acpPreviewUnshare: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpPreviewUnshare, sessionId),
    acpProbe: (agentKey) => ipcRenderer.invoke(LOCAL_CHANNEL.acpProbe, agentKey),
    acpProcesses: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpProcesses, sessionId),
    acpProcessStop: (sessionId, id) => ipcRenderer.invoke(LOCAL_CHANNEL.acpProcessStop, sessionId, id),
    acpQuestionAnswer: (id, answers) => ipcRenderer.invoke(LOCAL_CHANNEL.acpQuestionAnswer, id, answers),
    acpQuestionDecline: (id) => ipcRenderer.invoke(LOCAL_CHANNEL.acpQuestionDecline, id),
    acpQuestions: () => ipcRenderer.invoke(LOCAL_CHANNEL.acpQuestions),
    acpRegistryInstall: (id, version) => ipcRenderer.invoke(LOCAL_CHANNEL.acpRegistryInstall, id, version),
    acpRegistrySearch: (query) => ipcRenderer.invoke(LOCAL_CHANNEL.acpRegistrySearch, query),
    acpReports: () => ipcRenderer.invoke(LOCAL_CHANNEL.acpReports),
    acpSend: (sessionId, prompt, typed) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSend, sessionId, prompt, typed),
    acpSession: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSession, sessionId),
    acpSessionMode: (sessionId, mode) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSessionMode, sessionId, mode),
    acpSessions: () => ipcRenderer.invoke(LOCAL_CHANNEL.acpSessions),
    acpSetup: (folderId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSetup, folderId),
    acpSetupApprove: (folderId, hash) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSetupApprove, folderId, hash),
    acpSetupHold: (folderId, hold) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSetupHold, folderId, hold),
    acpSetupRevoke: (folderId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSetupRevoke, folderId),
    acpSignInAttempts: () => ipcRenderer.invoke(LOCAL_CHANNEL.acpSignInAttempts),
    acpSignInCancel: (agentKey) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSignInCancel, agentKey),
    acpSignInOpen: (agentKey) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSignInOpen, agentKey),
    acpSignInStart: (agentKey, methodId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSignInStart, agentKey, methodId),
    acpSignInStatus: (agentKey) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSignInStatus, agentKey),
    acpSignOut: (agentKey) => ipcRenderer.invoke(LOCAL_CHANNEL.acpSignOut, agentKey),
    acpStart: (agentKey, folder) => ipcRenderer.invoke(LOCAL_CHANNEL.acpStart, agentKey, folder),
    acpTrustProject: (folderId, trusted, deviceId) => ipcRenderer.invoke(LOCAL_CHANNEL.acpTrustProject, folderId, trusted, deviceId),
    acpUpdate: (update) => ipcRenderer.invoke(LOCAL_CHANNEL.acpUpdate, update),
    acpView: () => ipcRenderer.invoke(LOCAL_CHANNEL.acpView),
    acpWorktreeCleanup: () => ipcRenderer.invoke(LOCAL_CHANNEL.acpWorktreeCleanup),
    acpWorktreeCommitRemove: (folderId, id) => ipcRenderer.invoke(LOCAL_CHANNEL.acpWorktreeCommitRemove, folderId, id),
    acpWorktreeKeep: (folderId, id) => ipcRenderer.invoke(LOCAL_CHANNEL.acpWorktreeKeep, folderId, id),
    acpWorktreeOpen: (folderId, id) => ipcRenderer.invoke(LOCAL_CHANNEL.acpWorktreeOpen, folderId, id),
    acpWorktreeRemove: (folderId, id) => ipcRenderer.invoke(LOCAL_CHANNEL.acpWorktreeRemove, folderId, id),
    acpWorktreeRunCleanup: (asOf) => ipcRenderer.invoke(LOCAL_CHANNEL.acpWorktreeRunCleanup, asOf),
    agentUsageGet: () => ipcRenderer.invoke(LOCAL_CHANNEL.agentUsageGet),
    agentUsageSend: () => ipcRenderer.invoke(LOCAL_CHANNEL.agentUsageSend),
    auditTail: () => ipcRenderer.invoke(LOCAL_CHANNEL.auditTail),
    browserClearProfile: (profile) => ipcRenderer.invoke(LOCAL_CHANNEL.browserClearProfile, profile),
    browserGet: () => ipcRenderer.invoke(LOCAL_CHANNEL.browserGet),
    browserImport: (request) => ipcRenderer.invoke(LOCAL_CHANNEL.browserImport, request),
    browserImportSources: () => ipcRenderer.invoke(LOCAL_CHANNEL.browserImportSources),
    browserProfiles: () => ipcRenderer.invoke(LOCAL_CHANNEL.browserProfiles),
    browserRecordings: () => ipcRenderer.invoke(LOCAL_CHANNEL.browserRecordings),
    browserRecordingsDelete: (id) => ipcRenderer.invoke(LOCAL_CHANNEL.browserRecordingsDelete, id),
    browserRecordingsOpen: (id) => ipcRenderer.invoke(LOCAL_CHANNEL.browserRecordingsOpen, id),
    browserRecordingsSet: (enabled) => ipcRenderer.invoke(LOCAL_CHANNEL.browserRecordingsSet, enabled),
    browserSet: (enabled) => ipcRenderer.invoke(LOCAL_CHANNEL.browserSet, enabled),
    checkpointsDelete: (folderId: string) => ipcRenderer.invoke(LOCAL_CHANNEL.checkpointsDelete, folderId),
    checkpointsInterrupted: () => ipcRenderer.invoke(LOCAL_CHANNEL.checkpointsInterrupted),
    checkpointsResume: (request) => ipcRenderer.invoke(LOCAL_CHANNEL.checkpointsResume, request),
    checkpointsTooLarge: () => ipcRenderer.invoke(LOCAL_CHANNEL.checkpointsTooLarge),
    confirm: (message) => ipcRenderer.invoke(LOCAL_CHANNEL.confirm, message),
    copyDiagnostics: (deviceId) => ipcRenderer.invoke(LOCAL_CHANNEL.copyDiagnostics, deviceId),
    filesGoOnWithout: () => ipcRenderer.invoke(LOCAL_CHANNEL.filesGoOnWithout),
    hostAcpUpdate: (deviceId, update) => ipcRenderer.invoke(LOCAL_CHANNEL.hostAcpUpdate, deviceId, update),
    hostConnect: (deviceId) => ipcRenderer.invoke(LOCAL_CHANNEL.hostConnect, deviceId),
    hostDisconnect: (deviceId) => ipcRenderer.invoke(LOCAL_CHANNEL.hostDisconnect, deviceId),
    hostDownload: (deviceId, path) => ipcRenderer.invoke(LOCAL_CHANNEL.hostDownload, deviceId, path),
    hostFileRead: (deviceId, path) => ipcRenderer.invoke(LOCAL_CHANNEL.hostFileRead, deviceId, path),
    hostFilesLast: () => ipcRenderer.invoke(LOCAL_CHANNEL.hostFilesLast),
    hostFilesList: (deviceId, path, after) => ipcRenderer.invoke(LOCAL_CHANNEL.hostFilesList, deviceId, path, after),
    hostForgetKey: (deviceId) => ipcRenderer.invoke(LOCAL_CHANNEL.hostForgetKey, deviceId),
    hostRemove: (deviceId) => ipcRenderer.invoke(LOCAL_CHANNEL.hostRemove, deviceId),
    hostSavedSessionsForget: (deviceId) => ipcRenderer.invoke(LOCAL_CHANNEL.hostSavedSessionsForget, deviceId),
    hostUpgrade: (deviceId) => ipcRenderer.invoke(LOCAL_CHANNEL.hostUpgrade, deviceId),
    inferenceFind: (id) => ipcRenderer.invoke(INFERENCE_CHANNEL.find, id),
    inferenceRequest: (message) => ipcRenderer.invoke(INFERENCE_CHANNEL.request, message),
    inferenceView: () => ipcRenderer.invoke(INFERENCE_CHANNEL.view),
    lidAwakeGet: () => ipcRenderer.invoke(LOCAL_CHANNEL.lidAwakeGet),
    lidAwakeSet: (isOn) => ipcRenderer.invoke(LOCAL_CHANNEL.lidAwakeSet, isOn),
    loadWarnings: () => ipcRenderer.invoke(LOCAL_CHANNEL.loadWarnings),
    mcpCommandsAdd: (reviewId, ids) => ipcRenderer.invoke(LOCAL_CHANNEL.mcpCommandsAdd, reviewId, ids),
    mcpCommandsCancel: (reviewId) => ipcRenderer.invoke(LOCAL_CHANNEL.mcpCommandsCancel, reviewId),
    mcpCommandsCurrent: () => ipcRenderer.invoke(LOCAL_CHANNEL.mcpCommandsCurrent),
    mcpCommandsStart: () => ipcRenderer.invoke(LOCAL_CHANNEL.mcpCommandsStart),
    mcpImportCancel: (reviewId) => ipcRenderer.invoke(LOCAL_CHANNEL.mcpImportCancel, reviewId),
    mcpImportCurrent: () => ipcRenderer.invoke(LOCAL_CHANNEL.mcpImportCurrent),
    mcpImportSend: (reviewId, ids) => ipcRenderer.invoke(LOCAL_CHANNEL.mcpImportSend, reviewId, ids),
    onAcpChanged: (handler) => {
        const listener = () => handler();

        ipcRenderer.on(LOCAL_EVENT.acp, listener);

        return () => ipcRenderer.removeListener(LOCAL_EVENT.acp, listener);
    },
    onAgentUsage: (handler) => {
        const listener = () => handler();

        ipcRenderer.on(LOCAL_EVENT.agentUsage, listener);

        return () => ipcRenderer.off(LOCAL_EVENT.agentUsage, listener);
    },
    onBrowserRecordings: (handler) => {
        const listener = () => handler();

        ipcRenderer.on(LOCAL_EVENT.browserRecordings, listener);

        return () => ipcRenderer.removeListener(LOCAL_EVENT.browserRecordings, listener);
    },
    onChanged: (handler) => {
        const listener = () => handler();

        ipcRenderer.on(LOCAL_EVENT.changed, listener);

        return () => ipcRenderer.removeListener(LOCAL_EVENT.changed, listener);
    },
    onInferenceChanged: (handler) => {
        const listener = () => handler();

        ipcRenderer.on(INFERENCE_CHANGED, listener);

        return () => ipcRenderer.removeListener(INFERENCE_CHANGED, listener);
    },
    onLidAwake: (handler) => {
        const listener = () => handler();

        ipcRenderer.on(LOCAL_EVENT.lidAwake, listener);

        return () => ipcRenderer.removeListener(LOCAL_EVENT.lidAwake, listener);
    },
    onMcpImport: (handler) => {
        const listener = () => handler();

        ipcRenderer.on(LOCAL_EVENT.mcpImport, listener);

        return () => ipcRenderer.removeListener(LOCAL_EVENT.mcpImport, listener);
    },
    onPromptQueued: (handler) => {
        const listener = () => handler();

        ipcRenderer.on(LOCAL_EVENT.prompt, listener);

        return () => ipcRenderer.removeListener(LOCAL_EVENT.prompt, listener);
    },
    openHostTerminal: (deviceId) => ipcRenderer.invoke(LOCAL_CHANNEL.openHostTerminal, deviceId),
    openSimulators: () => ipcRenderer.invoke(LOCAL_CHANNEL.simulatorsOpen),
    openTerminal: (folder) => ipcRenderer.invoke(LOCAL_CHANNEL.openTerminal, folder),
    overlayPeers: () => ipcRenderer.invoke(LOCAL_CHANNEL.overlayPeers),
    pickFolder: () => ipcRenderer.invoke(LOCAL_CHANNEL.pickFolder),
    previewDirectGet: () => ipcRenderer.invoke(LOCAL_CHANNEL.previewDirectGet),
    previewDirectSet: (isOn) => ipcRenderer.invoke(LOCAL_CHANNEL.previewDirectSet, isOn),
    promptAnswer: (id, answer) => ipcRenderer.invoke(LOCAL_CHANNEL.promptAnswer, id, answer),
    promptCurrent: () => ipcRenderer.invoke(LOCAL_CHANNEL.promptCurrent),
    promptSecret: (id, secret, keep, save) => ipcRenderer.invoke(LOCAL_CHANNEL.promptSecret, id, secret, keep, save),
    promptTouchId: (id, keep) => ipcRenderer.invoke(LOCAL_CHANNEL.promptTouchId, id, keep),
    savedSessionForget: (sessionId) => ipcRenderer.invoke(LOCAL_CHANNEL.savedSessionForget, sessionId),
    savedSessionsForget: () => ipcRenderer.invoke(LOCAL_CHANNEL.savedSessionsForget),
    settingsGet: () => ipcRenderer.invoke(LOCAL_CHANNEL.settingsGet),
    settingsUpdate: (update) => ipcRenderer.invoke(LOCAL_CHANNEL.settingsUpdate, update),
    stopKeyTurns: () => ipcRenderer.invoke(LOCAL_CHANNEL.stopKeyTurns),
    stopUnattendedWork: (agentKey, folderId) => ipcRenderer.invoke(LOCAL_CHANNEL.stopUnattendedWork, agentKey, folderId),
    terminalAvailability: () => ipcRenderer.invoke(LOCAL_CHANNEL.terminalAvailability),
    terminalSshAvailability: () => ipcRenderer.invoke(LOCAL_CHANNEL.terminalSshAvailability),
    unattendedRules: (agentKey) => ipcRenderer.invoke(LOCAL_CHANNEL.unattendedRules, agentKey),
    unattendedWork: (agentKey, folderId) => ipcRenderer.invoke(LOCAL_CHANNEL.unattendedWork, agentKey, folderId),
    usageMeasuringGet: () => ipcRenderer.invoke(LOCAL_CHANNEL.usageMeasuringGet),
    usageMeasuringSet: (isOn) => ipcRenderer.invoke(LOCAL_CHANNEL.usageMeasuringSet, isOn),
};

contextBridge.exposeInMainWorld("neoreDevice", api);
