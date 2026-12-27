import { PULL_REQUEST_BODY_MAX, PULL_REQUEST_TITLE_MAX } from "@neore/client-runtime";
import { Modal, ScrollView, Text, View } from "react-native";

import { COLORS } from "@/lib/colors";

import { Action, Field } from "./controls";
import type { CommitDraft } from "./draft";
import { FilesSection } from "./files-section";
import { rulesOf } from "./sheet-rules";
import { StatusSection } from "./status-section";
import { canStartAgain } from "./status-text";
import { hostCommitText } from "./text";
import type { FilesState } from "./use-changed-files";
import type { HostCommit } from "./use-host-commit";

interface CommitSheetProps {
    /** Whether the server can be written to now: offline, nothing is sent. */
    canWrite: boolean;
    commit: HostCommit;
    draft: CommitDraft;
    files: FilesState;
    onClose: () => void;
    onDraft: (draft: CommitDraft) => void;
    onReread: () => void;
}

/**
 * The sheet that commits the files a computer chat changed and pushes the branch, then opens the pull request: the person types the text, reads what is
 * listed, and the computer does the rest. What is said about the commit is only ever what the computer answered (`statusOf`).
 */
export const CommitSheet = ({ canWrite, commit, draft, files, onClose, onDraft, onReread }: CommitSheetProps) => {
    const text = hostCommitText();
    const { cancel, open, pullRequest, reset, start, state } = commit;
    const rules = rulesOf({ canWrite, draft, files, pullRequest, state });
    const paths = files.kind === "ready" ? files.paths : [];

    // The next commit is a new one: the message of the last is not carried into it. The pull request's text stays.
    const commitMore = () => {
        onDraft({ ...draft, commit: "" });
        reset();
    };

    return (
        <Modal animationType="slide" onRequestClose={onClose} presentationStyle="pageSheet" visible>
            <View accessibilityViewIsModal style={{ backgroundColor: COLORS.paper, flex: 1 }}>
                <ScrollView automaticallyAdjustKeyboardInsets contentContainerStyle={{ gap: 12, padding: 16 }} keyboardShouldPersistTaps="handled">
                    <Text accessibilityRole="header" style={{ color: COLORS.ink, fontSize: 20, fontWeight: "700" }}>
                        {text.title}
                    </Text>
                    <Text style={{ color: COLORS.quiet }}>{text.intro}</Text>
                    {canWrite ? null : <Text style={{ color: COLORS.error }}>{text.offline}</Text>}
                    <FilesSection files={files} onReread={onReread} />
                    <Field
                        hint={rules.fits ? undefined : text.commitTooLong}
                        isInvalid={!rules.fits}
                        isMultiline
                        isReadOnly={rules.isBusy || rules.isMade}
                        label={text.commitMessage}
                        onChange={(value) => onDraft({ ...draft, commit: value })}
                        value={draft.commit}
                    />
                    <Field
                        hint={rules.titleBlocks ? text.titleNeeded : undefined}
                        isInvalid={rules.titleBlocks}
                        isReadOnly={rules.isPullRequestFinished}
                        label={text.titleLabel}
                        maxLength={PULL_REQUEST_TITLE_MAX}
                        onChange={(value) => onDraft({ ...draft, title: value })}
                        value={draft.title}
                    />
                    <Field
                        isMultiline
                        isReadOnly={rules.isPullRequestFinished}
                        label={text.bodyLabel}
                        maxLength={PULL_REQUEST_BODY_MAX}
                        onChange={(value) => onDraft({ ...draft, body: value })}
                        value={draft.body}
                    />
                    <StatusSection commit={commit} />
                    <View style={{ gap: 8 }}>
                        {rules.isMade
                            ? (
                            <Action isDisabled={!rules.canOpen} isPrimary label={text.openRequest} onPress={() => open({ body: draft.body, title: draft.title })} />
                            )
                            : (
                            <Action isDisabled={!rules.canStart} isPrimary label={text.commitAndPush} onPress={() => start({ message: draft.commit, paths })} />
                            )}
                        {state.kind === "running" ? <Action isDisabled={!canWrite} label={text.stop} onPress={cancel} /> : null}
                        {canStartAgain(state) ? <Action label={text.tryAgain} onPress={reset} /> : null}
                        {rules.isMade
                            ? (
                            <Action isDisabled={pullRequest.kind === "opening"} label={text.commitMore} onPress={commitMore} />
                            )
                            : null}
                        <Action label={text.close} onPress={onClose} />
                    </View>
                </ScrollView>
            </View>
        </Modal>
    );
};
