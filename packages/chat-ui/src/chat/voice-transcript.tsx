import { useLingui } from "@lingui/react/macro";

/** What a voice note says, under its recording: for whoever cannot listen, and what a model that cannot hear was sent. Shown as it was heard, not as markdown. */
const VoiceTranscript = ({ text }: { text: string }) => {
    const { t } = useLingui();

    return (
        <details className="mt-1 text-sm" open>
            <summary className="text-muted-foreground focus-visible:ring-ring w-fit cursor-pointer rounded-sm text-xs font-medium focus-visible:ring-2 focus-visible:outline-none">
                {t`Transcript`}
            </summary>
            <p className="mt-1 whitespace-pre-wrap" data-find-text="">
                {text}
            </p>
        </details>
    );
};

export default VoiceTranscript;
