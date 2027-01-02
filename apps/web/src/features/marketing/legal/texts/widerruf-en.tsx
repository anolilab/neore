import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "geltung", title: "Who it applies to" },
    { id: "widerrufsrecht", title: "Right of withdrawal" },
    { id: "folgen", title: "Effects of withdrawal" },
    { id: "formular", title: "Model withdrawal form" },
    { id: "kuendigung", title: "Withdrawal or cancellation" },
];

const WiderrufEn: FC = () => (
    <LegalPage contents={CONTENTS} language="en" path="/widerruf" stand="Version of 2 January 2027" title="Right of withdrawal">
        <section id="geltung">
            <h2>1. Who it applies to</h2>
            <p>Consumers have a statutory right of withdrawal when they buy a paid plan. Businesses do not.</p>
            <p>
                The paid plans are sold by Creem OÜ (until 18 December 2026: Armitage Labs OÜ), Rotermanni 14, 10111 Tallinn, Estonia. In the notice and the
                model form, “we” and “us” mean Creem.
            </p>
            <p>
                We, the provider of Neore (Daniel Bannert, Bäckergasse 37, 93059 Regensburg, Germany, email: security@neore.ai), accept your withdrawal too and
                pass it on to Creem without delay. The quickest way is online: <Link to="/widerrufen">Withdraw from a contract</Link>.
            </p>
        </section>
        <section id="widerrufsrecht">
            <h2>2. Right of withdrawal</h2>
            <p>You have the right to withdraw from this contract within 14 days without giving any reason.</p>
            <p>The withdrawal period will expire after 14 days from the day of the conclusion of the contract.</p>
            <p>
                To exercise the right of withdrawal, you must inform us (Creem OÜ, Rotermanni 14, 10111 Tallinn, Estonia, email: support@creem.io) of your
                decision to withdraw from this contract by an unequivocal statement (e.g. a letter sent by post or e-mail). You may use the attached model
                withdrawal form, but it is not obligatory.
            </p>
            <p>
                You can also exercise your right of withdrawal online at <Link to="/widerrufen">Withdraw from a contract</Link>. If you use this online
                function, we will send you without delay, on a durable medium (e.g. by e-mail), an acknowledgement of receipt with the content of the withdrawal
                statement and the date and time of its receipt.
            </p>
            <p>
                To meet the withdrawal deadline, it is sufficient for you to send your communication concerning your exercise of the right of withdrawal before
                the withdrawal period has expired.
            </p>
        </section>
        <section id="folgen">
            <h2>3. Effects of withdrawal</h2>
            <p>
                If you withdraw from this contract, we shall reimburse to you all payments received from you, including the costs of delivery (with the
                exception of the supplementary costs resulting from your choice of a type of delivery other than the least expensive type of standard delivery
                offered by us), without undue delay and in any event not later than 14 days from the day on which we are informed about your decision to
                withdraw from this contract. We will carry out such reimbursement using the same means of payment as you used for the initial transaction,
                unless you have expressly agreed otherwise; in any event, you will not incur any fees as a result of such reimbursement.
            </p>
            <p>
                If you requested to begin the performance of services during the withdrawal period, you shall pay us an amount which is in proportion to what
                has been provided until you have communicated us your withdrawal from this contract, in comparison with the full coverage of the contract.
            </p>
        </section>
        <section id="formular">
            <h2>4. Model withdrawal form</h2>
            <p>(Complete and return this form only if you wish to withdraw from the contract.)</p>
            <ul>
                <li>To Creem OÜ, Rotermanni 14, 10111 Tallinn, Estonia, email: support@creem.io:</li>
                <li>
                    I/We (*) hereby give notice that I/We (*) withdraw from my/our (*) contract of sale of the following goods (*)/for the provision of the
                    following service (*)
                </li>
                <li>Ordered on (*)/received on (*)</li>
                <li>Name of consumer(s)</li>
                <li>Address of consumer(s)</li>
                <li>Signature of consumer(s) (only if this form is notified on paper)</li>
                <li>Date</li>
            </ul>
            <p>(*) Delete as appropriate.</p>
        </section>
        <section id="kuendigung">
            <h2>5. Withdrawal or cancellation</h2>
            <p>
                Withdrawal undoes the purchase within the first 14 days. After that you can cancel at any time:{" "}
                <Link to="/kuendigen">Cancel contracts here</Link>.
            </p>
        </section>
    </LegalPage>
);

export default WiderrufEn;
