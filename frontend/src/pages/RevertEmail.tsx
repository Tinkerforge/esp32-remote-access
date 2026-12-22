import { useEffect, useState } from "preact/hooks";
import { Button, Card } from "react-bootstrap";
import { useTranslation } from "react-i18next";
import { showAlert } from "../components/Alert";
import { replacePage } from "../navigation";
import { publicClient } from "../utils";

export function RevertEmail() {
    const {t} = useTranslation("", {useSuspense: false, keyPrefix: "revert_email"});
    const [token] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "");
    const [sending, setSending] = useState(false);
    const [reverted, setReverted] = useState(false);

    useEffect(() => {
        window.history.replaceState(window.history.state, "", window.location.pathname);
    }, []);

    // Needs a click, because mail scanners open links on their own.
    const revert = async () => {
        setSending(true);
        try {
            const {response, error} = await publicClient.POST("/auth/revert_email", {body: {token}});
            if (response.status === 200) {
                setReverted(true);
            } else {
                showAlert(t("failed", {status: response.status, response: error}), "danger");
            }
        } catch (err) {
            console.error(err);
            showAlert(t("unreachable"), "danger");
        } finally {
            setSending(false);
        }
    }

    return <Card className="p-0 col-10 col-lg-5 col-xl-3">
        <Card.Header>
            <Card.Title>{t("heading")}</Card.Title>
        </Card.Header>
        <Card.Body>
            {reverted
                ? <>
                    <p>{t("success")}</p>
                    <p>{t("success_password")}</p>
                </>
                : <p>{t("body")}</p>}
        </Card.Body>
        <Card.Footer>
            {reverted
                ? <Button variant="primary" onClick={() => replacePage("/")}>{t("to_login")}</Button>
                : <Button variant="danger" disabled={sending} onClick={revert}>{t("submit")}</Button>}
        </Card.Footer>
    </Card>
}
