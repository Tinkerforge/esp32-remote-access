/* esp32-remote-access
 * Copyright (C) 2024 Frederic Henrichs <frederic@tinkerforge.com>
 *
 * This library is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Lesser General Public
 * License as published by the Free Software Foundation; either
 * version 2 of the License, or (at your option) any later version.
 *
 * This library is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
 * Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public
 * License along with this library; if not, write to the
 * Free Software Foundation, Inc., 59 Temple Place - Suite 330,
 * Boston, MA 02111-1307, USA.
 */

import { Component } from "preact";
import { Form, Button, Modal, Card, Container, Collapse, Row, Col } from "react-bootstrap";
import { useState } from "preact/hooks";
import { fetchClient, isDebugMode, concat_salts, generate_hash, generate_random_bytes, get_salt, get_salt_for_user } from "../utils";
import sodium from "libsodium-wrappers";
import { logout } from "../components/Navbar";
import { activeAccount } from "../accounts";
import { useTranslation } from "react-i18next";
import { useSignal } from "@preact/signals";
import { PasswordComponent } from "../components/PasswordComponent";
import i18n from "../i18n";
import { showAlert } from "../components/Alert";
import { Base64 } from "js-base64";
import { saveRecoveryData } from "../components/RecoveryDataComponent";
import { reloadPage } from "../navigation";

interface UserState {
    id: string,
    name: string,
    email: string,
    has_old_charger: boolean,
}

interface State {
    isDirty: boolean
    user: UserState
    validated: boolean
    nameIsValid: boolean
    emailIsValid: boolean
    password: string
    passwordIsValid: boolean
    submitting: boolean
}

let email = "";

class UserComponent extends Component<Record<string, never>, State> {
    constructor() {
        super();

        const state = {
            id: "",
            name: "",
            email: "",
            has_old_charger: false,
        };

        this.state = {
            isDirty: false,
            user: state,
            validated: false,
            nameIsValid: true,
            emailIsValid: true,
            password: "",
            passwordIsValid: true,
            submitting: false,
        }

        fetchClient.GET("/user/me", {credentials: "same-origin"}).then(({data, error, response}) => {
            if (data) {
                email = data.email;
                this.setState({user: data});
            } else if (error) {
                showAlert(i18n.t("user.get_user_failed", {status: response.status, response: error}), "danger");
            }
        });
    }

    emailChanged = () => this.state.isDirty && this.state.user.email.toLowerCase() !== email.toLowerCase();

    validateForm = () => {
        const nameIsValid = this.state.user.name.trim().length > 0;
        const passwordIsValid = !this.emailChanged() || this.state.password.length > 0;

        this.setState({
            nameIsValid,
            passwordIsValid,
            validated: true
        });

        return nameIsValid && passwordIsValid;
    }

    submit = async (e: SubmitEvent) => {
        e.preventDefault();

        if (this.state.submitting || !this.validateForm()) {
            return;
        }

        // The form can be edited while the password is hashed.
        const {user, password} = this.state;
        this.setState({submitting: true});
        try {
            let login_key: number[] | undefined;
            if (this.emailChanged()) {
                // The login salt is stored for every logged in account
                const loginSalt = Base64.toUint8Array(activeAccount?.loginSalt ?? "");
                login_key = [].slice.call(await generate_hash(password, loginSalt));
            }

            const {response, error} = await fetchClient.PUT("/user/update_user", {body: {...user, login_key}, credentials: "same-origin"});
            const status = response.status;
            if (status === 200) {
                reloadPage();
            } else if (status === 401 && login_key) {
                this.setState({passwordIsValid: false});
            } else if (error) {
                showAlert(i18n.t("user.update_user_failed", {status, response: error}), "danger");
            }
        } finally {
            this.setState({submitting: false});
        }
    }

    render() {
        const {t} = useTranslation("", {useSuspense: false, keyPrefix: "user"});
        return (<>
            <Form onSubmit={this.submit} noValidate>
                <Form.Group className="pb-3" controlId="userId">
                    <Form.Label className="text-muted">{t("user_id")}</Form.Label>
                    <Form.Control type="text" disabled value={this.state.user.id} className="bg-light" />
                </Form.Group>
                <Form.Group className="pb-3" controlId="userEmail">
                    <Form.Label className="text-muted">{t("email")}</Form.Label>
                    <Form.Control required type="email" value={this.state.user.email} onChange={(e) => {
                        const input = e.target as HTMLInputElement;
                        this.setState({user: {...this.state.user, email: input.value}, isDirty: true, emailIsValid: input.validity.valid});
                    }} isInvalid={this.state.validated && !this.state.emailIsValid} disabled={this.state.user.has_old_charger} />
                    {this.state.user.has_old_charger &&
                        <Form.Text className="text-danger">
                            {t("email_change_disabled")}
                        </Form.Text>
                    }
                </Form.Group>
                {this.emailChanged() && <Form.Group className="pb-3" controlId="userEmailPassword">
                    <Form.Label className="text-muted">{t("current_password")}</Form.Label>
                    <PasswordComponent
                        autoComplete="current-password"
                        value={this.state.password}
                        onChange={(password) => this.setState({password, passwordIsValid: true})}
                        isInvalid={!this.state.passwordIsValid}
                        invalidMessage={t("password_invalid")} />
                    <Form.Text>{t("email_change_password")}</Form.Text>
                </Form.Group>}
                <Form.Group className="pb-3" controlId="userName">
                    <Form.Label className="text-muted">{t("name")}</Form.Label>
                    <Form.Control required type="text" maxLength={64} value={this.state.user.name} onChange={(e) => {
                        this.setState({user: {...this.state.user, name: (e.target as HTMLInputElement).value}, isDirty: true, nameIsValid: true});
                    }} isInvalid={!this.state.nameIsValid} />
                    <Form.Control.Feedback type="invalid">
                        {t("invalid_name")}
                    </Form.Control.Feedback>
                </Form.Group>
                <Button type="submit" variant="primary" disabled={!this.state.isDirty || this.state.submitting}>
                    {t("save_changes")}
                </Button>
            </Form>
        </>)
    }
}

export function User() {
    const [showPasswordReset, setShowPasswordReset] = useState(false);
    const [deleteUser, setDeleteUser] = useState({show: false, password: "", password_valid: true});
    const [currentPassword, setCurrentPassword] = useState("");
    const [currentPasswordIsValid, setCurrentPasswordIsValid] = useState(true);
    const [newPassword, setNewPassword] = useState("");
    const [newPasswordIsValid, setNewPasswordIsValid] = useState(true);
    const [confirmNewPassword, setConfirmNewPassword] = useState("");
    const [confirmNewPasswordIsValid, setConfirmNewPasswordIsValid] = useState(true);
    const [showRecoveryModal, setShowRecoveryModal] = useState(false);
    const [recoveryPassword, setRecoveryPassword] = useState("");
    const [recoveryPasswordValid, setRecoveryPasswordValid] = useState(true);
    const storagePersisted = useSignal(false);

    // navigator.storage is not available in jsdom and some browsers
    const storageManager: StorageManager | undefined = (navigator as unknown as { storage?: StorageManager }).storage;
    if (storageManager && typeof storageManager.persisted === "function") {
        storageManager.persisted().then((persisted) => {
            storagePersisted.value = persisted;
        });
    }
    const validated = useSignal(false);

    const handleUpdatePasswordClose = () => setShowPasswordReset(false);
    const handleUpdatePasswordShow = () => setShowPasswordReset(true);
    const handleDelteUserClose = () => setDeleteUser({...deleteUser, show: false});
    const handleDeleteUserShow = () => setDeleteUser({...deleteUser, show: true});
    const handleRecoveryClose = () => { setShowRecoveryModal(false); setRecoveryPassword(""); setRecoveryPasswordValid(true); };
    const handleRecoveryShow = () => setShowRecoveryModal(true);

    const checkPasswords = (newPassword: string, confirmNewPassword: string) => {
        let ret = true;
        if (newPassword.length < 8) {
            setNewPasswordIsValid(false);
            ret = false;
        } else {
            setNewPasswordIsValid(true);
        }

        if (newPassword !== confirmNewPassword) {
            setConfirmNewPasswordIsValid(false);
            ret = false;
        } else {
            setConfirmNewPasswordIsValid(true);
        }

        if (currentPassword.length === 0) {
            setCurrentPasswordIsValid(false);
            ret = false;
        } else {
            setCurrentPasswordIsValid(true);
        }

        validated.value = true;

        return ret;
    }

    const submitUpdatePassword = async (e: SubmitEvent) => {
        e.preventDefault();
        e.stopPropagation();

        if (!checkPasswords(newPassword, confirmNewPassword)) {
            return;
        }

        const {data, error, response} = await fetchClient.GET("/user/get_secret", {credentials: "same-origin"});
        const status = response.status;
        if (error) {
            showAlert(i18n.t("user.update_password_failed", {status, response: error}), "danger");
            return;
        }

        const {
            secret,
            secret_nonce,
            secret_salt
        } = data;

        const secret_key = await generate_hash(currentPassword, new Uint8Array(secret_salt), sodium.crypto_secretbox_KEYBYTES);
        const decrypted_secret = sodium.crypto_secretbox_open_easy(new Uint8Array(secret), new Uint8Array(secret_nonce), secret_key);

        const salt1 = await get_salt();
        const new_secret_salt = concat_salts(salt1);
        const new_secret_key = await generate_hash(newPassword, new_secret_salt, sodium.crypto_secretbox_KEYBYTES);

        const new_secret_nonce = generate_random_bytes(sodium.crypto_secretbox_NONCEBYTES);
        const new_encrypted_secret = sodium.crypto_secretbox_easy(decrypted_secret, new_secret_nonce, new_secret_key);

        const login_salt = await get_salt_for_user(email);
        const login_key = await generate_hash(currentPassword, login_salt);

        const salt3 = await get_salt();
        const new_login_salt = concat_salts(salt3);
        const new_login_key = await generate_hash(newPassword, new_login_salt);

        const payload = {
            old_login_key: [].slice.call(login_key),
            new_login_key: [].slice.call(new_login_key),
            new_login_salt: [].slice.call(new_login_salt),
            new_secret_nonce: [].slice.call(new_secret_nonce),
            new_secret_salt: [].slice.call(new_secret_salt),
            new_encrypted_secret: [].slice.call(new Uint8Array(new_encrypted_secret)),
        };

        {
            const {response, error} = await fetchClient.PUT("/user/update_password", {body: payload, credentials: "same-origin"});
            if (response.status === 200) {
                logout(false, true);
                handleUpdatePasswordClose();
            } else {
                showAlert(i18n.t("user.update_password_failed", {status: response.status, response: error}), "danger");
            }
        }
    };

    const submitDeleteUser = async (e: SubmitEvent) => {
        e.preventDefault();

        // The login salt is stored for every logged in account
        const loginSalt = Base64.toUint8Array(activeAccount?.loginSalt ?? "");
        const loginKey = await generate_hash(deleteUser.password, loginSalt);

        const {response, error} = await fetchClient.DELETE("/user/delete", {
            credentials: "include",
            body: {
                login_key: [].slice.call(loginKey)
            }
        });

        if (response.status === 200) {
            logout(false, true);
        } else if (response.status === 400) {
            setDeleteUser({...deleteUser, password_valid: false});
        } else {
            showAlert(i18n.t("delete_user", {status: response.status, response: error}), "danger");
            handleDelteUserClose();
        }
    }

    const {t} = useTranslation("", {useSuspense: false, keyPrefix: "user"});

    return (<>
        <Container>
            <Card className="my-4">
                <Card.Header className="pb-2">
                    <h5 className="mb-0">{t("profile_information")}</h5>
                </Card.Header>
                <Card.Body>
                    <UserComponent />
                </Card.Body>
                <Card.Header className="border-top">
                    <h5 className="mb-0">{t("local_settings")}</h5>
                </Card.Header>
                <Card.Body className="pt-3">
                    <Form.Check
                        type="switch"
                        id="debugMode"
                        label={t("debug_mode")}
                        checked={isDebugMode.value}
                        onClick={(e) => {
                            e.stopPropagation();
                            const newDebugMode = !isDebugMode.value;
                            isDebugMode.value = newDebugMode;
                            if (newDebugMode) {
                                localStorage.setItem("debugMode", "true");
                            } else {
                                localStorage.removeItem("debugMode");
                            }
                        }} />
                    <Collapse in={isDebugMode.value}>
                        <div className="mt-3">
                            <Row>
                                <Col>{`Storage persisted: ${storagePersisted.value ? "yes" : "no"}`}</Col>
                            </Row>
                            <Button
                                className="mt-2"
                                variant="secondary"
                                disabled={storagePersisted.value}
                                size="sm" onClick={async () => {
                                    if (storageManager && typeof storageManager.persist === "function") {
                                        storagePersisted.value = await storageManager.persist();
                                    }
                                }}>Request Storage Persistence</Button>
                        </div>
                    </Collapse>
                </Card.Body>
                <Card.Header className="border-top pb-2">
                    <h5 className="mb-0">{t("account_actions")}</h5>
                </Card.Header>
                <Card.Body className="pt-3">
                    <div className="d-flex flex-wrap gap-3">
                        <Button variant="primary" onClick={handleUpdatePasswordShow}>
                            {t("change_password")}
                        </Button>
                        <Button variant="secondary" onClick={handleRecoveryShow}>
                            {t("save_recovery_file")}
                        </Button>
                        <Button variant="warning" onClick={() => logout(true)}>
                            {t("logout_all")}
                        </Button>
                        <Button variant="danger" onClick={handleDeleteUserShow}>
                            {t("delete_user")}
                        </Button>
                    </div>
                </Card.Body>
            </Card>
        </Container>

        {/* Delete user modal */}
        <Modal show={deleteUser.show} onHide={handleDelteUserClose} centered>
            <Form onSubmit={submitDeleteUser} validated={validated.value} noValidate>
                <Modal.Header>
                    <Modal.Title>
                        {t("delete_user")}
                    </Modal.Title>
                </Modal.Header>
                <Modal.Body>
                    <Form.Group className="pb-3" controlId="deleteUserPassword">
                        <Form.Label>{t("password")}</Form.Label>
                        <PasswordComponent autoComplete="current-password" value={deleteUser.password} onChange={(e) => setDeleteUser({...deleteUser, password: e})} isInvalid={!deleteUser.password_valid} invalidMessage={t("password_invalid")} />
                    </Form.Group>
                </Modal.Body>
                <Modal.Footer>
                    <Button variant="outline-secondary" onClick={handleDelteUserClose}>
                        {t("close")}
                    </Button>
                    <Button variant="danger" type="submit">
                        {t("delete_user_button")}
                    </Button>
                </Modal.Footer>
            </Form>
        </Modal>

        {/* Save recovery file modal */}
        <Modal show={showRecoveryModal} onHide={handleRecoveryClose} centered>
            <Form onSubmit={async (e: SubmitEvent) => {
                e.preventDefault();
                if (recoveryPassword.length === 0) {
                    setRecoveryPasswordValid(false);
                    return;
                }

                const {data, error, response} = await fetchClient.GET("/user/get_secret", {credentials: "same-origin"});
                const status = response.status;
                if (error) {
                    showAlert(i18n.t("user.save_recovery_file_failed", {status, response: error}), "danger");
                    return;
                }

                const { secret, secret_nonce, secret_salt } = data;
                const secret_key = await generate_hash(recoveryPassword, new Uint8Array(secret_salt), sodium.crypto_secretbox_KEYBYTES);

                let decrypted_secret: Uint8Array;
                try {
                    decrypted_secret = sodium.crypto_secretbox_open_easy(new Uint8Array(secret), new Uint8Array(secret_nonce), secret_key);
                } catch {
                    setRecoveryPasswordValid(false);
                    return;
                }

                await saveRecoveryData(new Uint8Array(decrypted_secret), email);
                handleRecoveryClose();
            }} noValidate>
                <Modal.Header closeButton>
                    <Modal.Title>{t("save_recovery_file")}</Modal.Title>
                </Modal.Header>
                <Modal.Body>
                    <p className="mb-3">{t("save_recovery_file_password")}</p>
                    <Form.Group controlId="recoveryPassword">
                        <Form.Label>{t("password")}</Form.Label>
                        <PasswordComponent
                            value={recoveryPassword}
                            onChange={(e) => { setRecoveryPassword(e); setRecoveryPasswordValid(true); }}
                            isInvalid={!recoveryPasswordValid}
                            autoComplete="current-password"
                            invalidMessage={t("save_recovery_file_wrong_password")}
                        />
                    </Form.Group>
                </Modal.Body>
                <Modal.Footer>
                    <Button variant="outline-secondary" onClick={handleRecoveryClose}>
                        {t("close")}
                    </Button>
                    <Button variant="primary" type="submit">
                        {t("download")}
                    </Button>
                </Modal.Footer>
            </Form>
        </Modal>

        {/* Change password modal */}
        <Modal show={showPasswordReset} onHide={handleUpdatePasswordClose} centered>
            <Form onSubmit={(e) => {
                submitUpdatePassword(e);
            }} validated={validated.value} noValidate>
                <Modal.Header>
                    <Modal.Title>
                        {t("change_password")}
                    </Modal.Title>
                </Modal.Header>
                <Modal.Body>
                    <Form.Group className="pb-3" controlId="oldPassword">
                        <Form.Label>{t("current_password")}</Form.Label>
                        <PasswordComponent autoComplete="current-password" value={currentPassword} isInvalid={!currentPasswordIsValid} onChange={(e) => {
                            setCurrentPassword(e);
                        }} />
                    </Form.Group>
                    <Form.Group className="pb-3" controlId="newPassword">
                        <Form.Label>{t("new_password")}</Form.Label>
                        <PasswordComponent
                            autoComplete="new-password"
                            onChange={(e) => {
                                setNewPassword(e);
                                if (!confirmNewPasswordIsValid || !newPasswordIsValid) {
                                    checkPasswords(e, confirmNewPassword);
                                }
                            }}
                            value={newPassword}
                            showStrength={true}
                            isInvalid={!newPasswordIsValid}
                            invalidMessage={t("new_password_error_message")} />
                    </Form.Group>
                    <Form.Group className="pb-3" controlId="confirmNewPassword">
                        <Form.Label>{t("confirm_new_password")}</Form.Label>
                        <PasswordComponent autoComplete="new-password" value={confirmNewPassword} onChange={(e) => {
                            setConfirmNewPassword(e);
                            if (!confirmNewPasswordIsValid) {
                                checkPasswords(newPassword, e);
                            }
                        }} isInvalid={!confirmNewPasswordIsValid} invalidMessage={t("confirm_new_password_error_message")} />
                    </Form.Group>
                </Modal.Body>
                <Modal.Footer>
                    <Button variant="outline-secondary" onClick={handleUpdatePasswordClose}>
                        {t("close")}
                    </Button>
                    <Button variant="primary" type="submit">
                        {t("change_password_button")}
                    </Button>
                </Modal.Footer>
            </Form>
        </Modal>
    </>)
}
