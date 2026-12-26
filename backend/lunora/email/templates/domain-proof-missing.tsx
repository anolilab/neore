import { BaseEmail } from "./components/base-email";
import { Text } from "./components/primitives";
import { styles } from "./components/styles";

const DomainProofMissingEmail = ({ domain, isLapsed, lapsesOn }: { domain: string; isLapsed: boolean; lapsesOn: string }) => {
    const title = isLapsed ? `${domain} is no longer verified` : `The DNS record of ${domain} is missing`;

    return (
        <BaseEmail previewText={title} title={title}>
            <Text style={styles.text}>
                {isLapsed
                    ? `The DNS record that proves ${domain} is your organization's has been missing for a week. People with an address of ${domain} can no longer use your organization's single sign-on or join it without an invitation.`
                    : `Neore can no longer find the DNS record that proves ${domain} is your organization's. If it is not back by ${lapsesOn}, people with an address of ${domain} can no longer use your organization's single sign-on or join it without an invitation.`}
            </Text>
            <Text style={styles.quiet}>
                The record to add is in Settings, under Organization, in Company domains. If the domain is no longer yours, remove it there.
            </Text>
        </BaseEmail>
    );
};

export default DomainProofMissingEmail;
