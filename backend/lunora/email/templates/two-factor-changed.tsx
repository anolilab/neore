import { BaseEmail } from "./components/base-email";
import { Text } from "./components/primitives";
import { styles } from "./components/styles";

const TwoFactorChangedEmail = ({ enabled }: { enabled: boolean }) => {
    const title = enabled ? "Two-factor sign-in was turned on" : "Two-factor sign-in was turned off";

    return (
        <BaseEmail previewText={title} title={title}>
            <Text style={styles.text}>
                {enabled
                    ? "An authenticator app was added to your account. Neore can ask for its code when you sign in."
                    : "The authenticator app was removed from your account. Neore no longer asks for its code."}
            </Text>
            <Text style={styles.quiet}>
                If this was not you, someone else can sign in to your account. Reset your password, sign out every session in your security settings and
                contact support.
            </Text>
        </BaseEmail>
    );
};

export default TwoFactorChangedEmail;
