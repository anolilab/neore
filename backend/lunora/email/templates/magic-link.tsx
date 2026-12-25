import { BaseEmail, EmailAction } from "./components/base-email";
import { Text } from "./components/primitives";
import { styles } from "./components/styles";

const MagicLinkEmail = ({ url }: { url: string }) => (
    <BaseEmail previewText="Your link to sign in to Neore" title="Sign in">
        <Text style={styles.text}>This link signs you in. It works once.</Text>
        <EmailAction href={url}>Sign in</EmailAction>
        <Text style={styles.quiet}>If you didn&apos;t try to sign in, you can ignore this email.</Text>
    </BaseEmail>
);

export default MagicLinkEmail;
