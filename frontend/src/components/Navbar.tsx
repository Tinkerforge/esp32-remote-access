import { useLocation } from "preact-iso";
import Nav from "react-bootstrap/Nav";
import { AppState, fetchClient, FRONTEND_URL, loggedIn, invalidateActiveAccount, clearSecretKeyFromServiceWorker, clearAllSecretKeysFromServiceWorker, endAccountSession, endAllAccountSessions, leaveAccount, withAccountSessionLock } from "../utils";
import { useTranslation } from "react-i18next";
import { Navbar } from "react-bootstrap";
import Median from "median-js-bridge";
import i18n from "../i18n";
import { useEffect, useState } from "preact/hooks";
import { Key, Server } from "react-feather";
import { signal } from "@preact/signals";
import logo from "logo";
import { deferAlert, showAlert } from "./Alert";
import { accounts, activeAccount, loadAccounts, reloadAccounts, removeAccount, removeAllAccounts, updateAccount } from "../accounts";
import { AccountMenu, ADD_ACCOUNT_QUERY_PARAM } from "./AccountSwitcher";
import { reloadPage } from "../navigation";

export const connected = signal(false);
const accountEmail = signal("");

// discardNewerSignIn also removes a sign-in from another tab. Use it after changes that end every session of the account.
export async function logout(logout_all: boolean, discardNewerSignIn = false) {
    const account = activeAccount;
    invalidateActiveAccount();
    if (!account) {
        leaveAccount();
        return;
    }

    await withAccountSessionLock(async () => {
        const stored = loadAccounts().find((candidate) => candidate.id === account.id);
        if (!discardNewerSignIn && (!stored || stored.session !== account.session)) {
            if (stored && !stored.expired) {
                reloadPage();
            } else {
                reloadAccounts();
                leaveAccount();
            }
            return;
        }

        const sessionEnded = await endSessions(account.id, logout_all);
        const secretCleared = await clearSecretKeyFromServiceWorker(account.id).then(() => true, (e: unknown) => {
            console.error("Failed to remove the secret key of the account:", e);
            return false;
        });
        removeAccount(account.id);

        reportLogoutProblems(sessionEnded, secretCleared, leaveAccount());
    }, account.id);
}

async function endSessions(accountId: string, logout_all: boolean) {
    if (!logout_all) {
        return await endAccountSession(accountId);
    }

    try {
        if (await endAllAccountSessions(accountId)) {
            return true;
        }
    } catch (e) {
        console.error("Failed to end all sessions of the account:", e);
    }
    await endAccountSession(accountId);
    return false;
}

function reportLogoutProblems(sessionEnded: boolean, secretCleared: boolean, leavingPage: boolean) {
    const report = leavingPage ? deferAlert : showAlert;
    if (!sessionEnded) {
        report(i18n.t("navbar.logout_session_failed"), "warning");
    }
    if (!secretCleared) {
        report(i18n.t("navbar.logout_cleanup_failed"), "danger");
    }
}

export async function logoutAllAccounts() {
    invalidateActiveAccount();
    await withAccountSessionLock(async () => {
        const results = await Promise.all(loadAccounts()
            .filter((account) => !account.expired)
            .map((account) => endAccountSession(account.id)));

        const secretCleared = await clearAllSecretKeysFromServiceWorker().then(() => true, (e: unknown) => {
            console.error("Failed to remove the secret keys:", e);
            return false;
        });
        removeAllAccounts();
        loggedIn.value = AppState.LoggedOut;

        reportLogoutProblems(results.every(Boolean), secretCleared, false);
    });
}

export function setAppNavigation() {
    const items = [
        {
            label: i18n.t("navbar.chargers"),
            url: `${FRONTEND_URL}/devices`,
            icon: "fas fa-server"
        },
        {
            label: accountEmail.value ? `${i18n.t("navbar.user")} (${accountEmail.value})` : i18n.t("navbar.user"),
            url: `${FRONTEND_URL}/user`,
            icon: "fas fa-user"
        },
        {
            label: i18n.t("navbar.token"),
            url: `${FRONTEND_URL}/tokens`,
            icon: "fas fa-key"
        },
        ...accounts.value
            .filter((account) => account.id !== activeAccount?.id && !account.expired)
            .map((account) => ({
                label: i18n.t("navbar.switch_to", {email: account.email}),
                url: `${FRONTEND_URL}/devices?account=${encodeURIComponent(account.id)}`,
                icon: "fas fa-exchange-alt"
            })),
        {
            label: i18n.t("navbar.add_account"),
            url: `${FRONTEND_URL}/devices?${ADD_ACCOUNT_QUERY_PARAM}=true`,
            icon: "fas fa-user-plus"
        }
    ];
    Median.sidebar.setItems({ items, enabled: true, persist: true });
    return <></>;
}

export function CustomNavbar() {
    const { path } = useLocation();
    const [expanded, setExpanded] = useState(false);
    const {t} = useTranslation("", {useSuspense: false, keyPrefix: "navbar"});

    useEffect(() => {
        let active = true;

        const loadAccount = async () => {
            try {
                const { data } = await fetchClient.GET("/user/me", { credentials: "same-origin" });
                if (active && data) {
                    accountEmail.value = data.email;
                    if (activeAccount && activeAccount.email !== data.email) {
                        updateAccount(activeAccount.id, { email: data.email });
                    }
                }
            } catch (error) {
                console.warn("Failed to load account information", error);
            }
        };

        loadAccount();
        return () => {
            active = false;
            accountEmail.value = "";
        };
    }, []);

    if (Median.isNativeApp()) {
        const viewingDevice = /^\/(?:chargers|devices)\//.test(path);
        return connected.value || viewingDevice ? <></> : setAppNavigation();
    }

    return (
        <Navbar id="remote_access_navbar" expanded={expanded} expand="md" hidden={connected.value} className="navbar-dark sticky-top flex-row flex-md-nowrap p-2 mb-2">
                <a href="/"><img class="pt-2 pb-2 ps-2" src={logo} style="max-width: calc(100vw - 80px); image-rendering: crisp-edges" alt="logo" /></a>
                <Navbar.Toggle onClick={() => setExpanded(!expanded)} id="navbar-toggler" aria-controls="basic-navbar-nav" />
                <Navbar.Collapse id="navbar-nav" className="sidebar px-2 py-1">
                    <Nav className="me-auto ps-2">
                        <Nav.Link className="d-flex align-items-center" onClick={() => setExpanded(false)} href="/devices" active={ path === "/devices"}>
                            <Server />
                            <p class="ms-1 mb-0">
                                {t("chargers")}
                            </p>
                        </Nav.Link>
                        <Nav.Link className="d-flex align-items-center" onClick={() => setExpanded(false)} href="/tokens" active={ path === "/tokens"}>
                            <Key />
                            <p class="ms-1 mb-0">
                                {t("token")}
                            </p>
                        </Nav.Link>
                    </Nav>
                    <hr class="d-block d-md-none my-1" style={{color: "#5a6268"}} />
                    <Nav className="ps-2">
                        <AccountMenu
                            email={accountEmail.value}
                            active={path === "/user"}
                            onNavigate={() => setExpanded(false)}
                            onLogout={() => logout(false)}
                            onLogoutAll={() => logoutAllAccounts()} />
                    </Nav>
                </Navbar.Collapse>
        </Navbar>
    )
}
