import type { DiffLineTokens } from "../utils/diff-highlight";

/**
 * The text of one diff line, with its leading `+`, `-` or space, coloured when it has tokens. The line is untrusted: every piece goes in as
 * React text, and all pieces together are exactly `text`.
 */
const DiffLineContent = ({ text, tokens }: { text: string; tokens: DiffLineTokens }) => {
    if (tokens === undefined) {
        return text;
    }

    return (
        <>
            {text.slice(0, 1)}
            {tokens.map(({ style, value }, index) =>
                style === undefined ? (
                    value
                ) : (
                    // Tokens have no identity beyond their place in the line.
                    // eslint-disable-next-line react-x/no-array-index-key
                    <span className="text-(--diff-token) dark:text-(--diff-token-dark)" key={index} style={style}>
                        {value}
                    </span>
                ),
            )}
        </>
    );
};

export default DiffLineContent;
