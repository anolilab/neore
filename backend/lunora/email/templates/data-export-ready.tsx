import { BaseEmail, EmailAction } from "./components/base-email";
import { Text } from "./components/primitives";
import { styles } from "./components/styles";

interface DataExportReadyEmailProps {
    downloadUrl: string;
    expiresAt: string;
}

const DataExportReadyEmail = ({ downloadUrl, expiresAt }: DataExportReadyEmailProps) => (
    <BaseEmail previewText="Your data export is ready to download" title="Your data export is ready">
        <Text style={styles.text}>It has your profile, settings, conversations, file metadata and prompts, in JSON format.</Text>
        <Text style={styles.text}>
            The link expires on <strong>{expiresAt}</strong>.
        </Text>
        <EmailAction href={downloadUrl}>Download your data</EmailAction>
        <Text style={styles.quiet}>If you did not ask for this export, please contact our support team immediately.</Text>
    </BaseEmail>
);

export default DataExportReadyEmail;
