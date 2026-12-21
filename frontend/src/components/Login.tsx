import { Component } from "preact";
import Button from "react-bootstrap/Button";
import Form from "react-bootstrap/Form";
import { clearLegacySession, createAccountClient, publicClient, reserveSecretKeyStorage, storeSecretKeyInServiceWorker, generate_hash, get_salt_for_user, withAccountSessionLock, SESSION_REQUEST_TIMEOUT } from "../utils";
import { showAlert } from "./Alert";
import { Modal } from "react-bootstrap";
import { useTranslation } from "react-i18next";
import { PasswordComponent } from "./PasswordComponent";
import { ResendVerification } from "./ResendVerification";
import sodium from "libsodium-wrappers";
import { Base64 } from "js-base64";
import i18n from "../i18n";
import { addAccount, switchAccount } from "../accounts";

interface LoginSchema {
    email: string,
    login_key: number[],
}

interface LoginProps {
    email?: string,
}

interface LoginState {
    email: string,
    password: string,
    show_modal: boolean,
    credentials_wrong: boolean,
    unverified_email: string | null,
}

export class Login extends Component<LoginProps, LoginState> {
    constructor(props: LoginProps) {
        super(props);
        this.state = {
            email: props.email ?? "",
            password: "",
            show_modal: false,
            credentials_wrong: false,
            unverified_email: null,
        };
    }

    async onSubmit(e: SubmitEvent) {
        e.preventDefault();
        const form = e.target as HTMLFormElement;
        if (form.checkValidity() === false) {
            e.stopPropagation();
        }

        this.setState({credentials_wrong: false, unverified_email: null});

        const { email, password } = this.state;
        let login_salt: Uint8Array;
        try {
            login_salt = await get_salt_for_user(email);
        } catch {
            this.setState({credentials_wrong: true});
            return;
        }

        const loginSaltBs64 = Base64.fromUint8Array(login_salt);

        const login_key = await generate_hash(password, login_salt);

        const login_schema: LoginSchema = {
            email,
            login_key: [].slice.call(login_key)
        };

        const accountId = await withAccountSessionLock(() => this.signIn(login_schema, loginSaltBs64, password)).catch((e: unknown) => {
            showAlert(String(e), "danger");
            return undefined;
        });
        if (accountId) {
            switchAccount(accountId, window.location.pathname + window.location.search);
        }
    }

    private async signIn(login_schema: LoginSchema, loginSaltBs64: string, password: string) {
        const signal = () => AbortSignal.timeout(SESSION_REQUEST_TIMEOUT);
        const {data: session, error, response} = await publicClient.POST("/auth/account_login", {body: login_schema, credentials: "same-origin", signal: signal()});
        if (response.status === 403) {
            this.setState({unverified_email: login_schema.email});
            showAlert(i18n.t("login.verify_before_login"), "danger", "login", i18n.t("login.verify_before_login_heading"));
            return;
        } else if (error || !session) {
            this.setState({credentials_wrong: true});
            return;
        }

        const reservation = await reserveSecretKeyStorage(session.id).catch((e: unknown) => {
            showAlert(String(e), "danger");
            return null;
        });
        if (!reservation) {
            return;
        }

        const accountClient = createAccountClient(session.id);
        const {data, response: secretResponse, error: secretError} = await accountClient.GET("/user/get_secret", {credentials: "same-origin", signal: signal()});
        if (200 !== secretResponse.status || !data) {
            const text = `Failed with status ${secretResponse.status}: ${secretError}`;
            showAlert(text, "danger");
            return;
        }
        const secret_salt = data.secret_salt;
        const secret_key = await generate_hash(password, new Uint8Array(secret_salt), sodium.crypto_secretbox_KEYBYTES);
        const encoded_key = Base64.fromUint8Array(secret_key);

        const {data: user} = await accountClient.GET("/user/me", {credentials: "same-origin", signal: signal()});

        try {
            await storeSecretKeyInServiceWorker(session.id, encoded_key, reservation, session.refresh_expires_at);
        } catch (e) {
            showAlert(String(e), "danger");
            return;
        }
        // TODO: Remove after 2027-03-21 together with clearLegacySession.
        await clearLegacySession();
        addAccount({
            id: session.id,
            email: user?.email ?? login_schema.email.toLowerCase(),
            loginSalt: loginSaltBs64,
        });
        return session.id;
    }

    render() {
        const {t} = useTranslation("", {useSuspense: false, keyPrefix: "login"});
        return (<>
            <Modal show={this.state.show_modal} onHide={() => this.setState({show_modal: false})}>
                <Modal.Header closeButton>
                    <Modal.Title>
                        {t("password_recovery")}
                    </Modal.Title>
                </Modal.Header>
                <Form onSubmit={async (e: SubmitEvent) => {
                    e.preventDefault();
                    const {response, error} = await publicClient.GET("/auth/start_recovery", {params: {query: {email: this.state.email}}, headers: {"X-Lang": i18n.language}});
                    if (response.status !== 200) {
                        this.setState({show_modal: false});
                        showAlert(t("error_alert_text", {status: response.status, text: error, interpolation: {escapeValue: false}}), "danger");
                    } else {
                        showAlert(t("success_alert_text"), "success", "login", t("success_alert_heading"));
                        this.setState({show_modal: false});
                    }
                }}>
                    <Modal.Body>
                        <Form.Group className="mb-3" controlId="startRecoveryEmail">
                            <Form.Label>{t("email")}</Form.Label>
                            <Form.Control type="email" placeholder={t("email")} value={this.state.email} onChange={(e) => {
                                this.setState({email: (e.target as HTMLInputElement).value, unverified_email: null});
                            }} />
                        </Form.Group>
                    </Modal.Body>
                    <Modal.Footer>
                        <Button variant="primary" type="submit">
                            {t("send")}
                        </Button>
                        <Button variant="secondary" type="button" onClick={() => this.setState({show_modal: false})}>
                            {t("close")}
                        </Button>
                    </Modal.Footer>
                </Form>
            </Modal>

            <Form onSubmit={async (e: SubmitEvent) => this.onSubmit(e)}>
                <Form.Group className="mb-3" controlId="loginEmail">
                    <Form.Label>{t("email")}</Form.Label>
                    <Form.Control autoComplete="email" isInvalid={this.state.credentials_wrong} type="email" placeholder={t("email")} value={this.state.email} onChange={(e) => {
                        this.setState({email: (e.target as HTMLInputElement).value, unverified_email: null});
                    }} />
                </Form.Group>
                <Form.Group className="mb-3" controlId="loginPassword" >
                    <Form.Label>{t("password")}</Form.Label>
                    <PasswordComponent
                        value={this.state.password}
                        onChange={(e) => {
                            this.setState({password: e});
                        }}
                        autoComplete="current-password"
                        invalidMessage={t("wrong_credentials")}
                        isInvalid={this.state.credentials_wrong} />
                </Form.Group>
                <Button variant="primary" type="submit" id="loginSubmit">
                    {t("login")}
                </Button>
                <a className="col mb-3 ms-3" href="" onClick={(e) => {
                        e.preventDefault();
                        this.setState({show_modal: true});
                    }}>{t("password_recovery")}</a>
            </Form>
            {this.state.unverified_email && <ResendVerification key={this.state.unverified_email} email={this.state.unverified_email} />}
        </>)
    }
}
