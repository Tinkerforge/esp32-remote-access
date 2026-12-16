import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { Dropdown, Modal } from "react-bootstrap";
import { useTranslation } from "react-i18next";
import { Check, LogOut, Settings, User, UserPlus } from "react-feather";
import { accounts, activeAccount, Account, switchAccount } from "../accounts";
import { Login } from "./Login";

export const ADD_ACCOUNT_QUERY_PARAM = "add_account";

// Email to prefill in the add account dialog. The dialog is hidden while this is null.
export const addAccountEmail = signal<string | null>(null);

export function AddAccountModal() {
    const {t} = useTranslation("", {useSuspense: false, keyPrefix: "navbar"});

    useEffect(() => {
        const url = new URL(window.location.href);
        if (url.searchParams.has(ADD_ACCOUNT_QUERY_PARAM)) {
            url.searchParams.delete(ADD_ACCOUNT_QUERY_PARAM);
            window.history.replaceState(window.history.state, "", url.toString());
            addAccountEmail.value = "";
        }
    }, []);

    return <Modal show={addAccountEmail.value !== null} onHide={() => addAccountEmail.value = null} centered>
        <Modal.Header closeButton>
            <Modal.Title>{t("add_account")}</Modal.Title>
        </Modal.Header>
        <Modal.Body>
            <Login email={addAccountEmail.value ?? ""} />
        </Modal.Body>
    </Modal>;
}

interface AccountMenuProps {
    email: string,
    active: boolean,
    onNavigate: () => void,
    onLogout: () => void,
    onLogoutAll: () => void,
}

export function AccountMenu(props: AccountMenuProps) {
    const {t} = useTranslation("", {useSuspense: false, keyPrefix: "navbar"});

    const selectAccount = (account: Account) => {
        props.onNavigate();
        if (account.id === activeAccount?.id) {
            return;
        }
        if (account.expired) {
            addAccountEmail.value = account.email;
        } else {
            switchAccount(account.id);
        }
    };

    return <Dropdown align="end">
        <Dropdown.Toggle id="account-menu" variant="link" className={`nav-link d-flex align-items-center${props.active ? " active" : ""}`}>
            <User />
            <span class="ms-1">{props.email || activeAccount?.email}</span>
        </Dropdown.Toggle>
        <Dropdown.Menu>
            {accounts.value.map((account) =>
                <Dropdown.Item
                    key={account.id}
                    className="d-flex align-items-center"
                    onClick={() => selectAccount(account)}>
                    <span class="me-2" style={{width: 24}}>
                        {account.id === activeAccount?.id ? <Check /> : null}
                    </span>
                    <span class="flex-grow-1">{account.email}</span>
                    {account.expired ? <small class="ms-2 text-muted">{t("sign_in_again")}</small> : null}
                </Dropdown.Item>
            )}
            <Dropdown.Divider />
            <Dropdown.Item className="d-flex align-items-center" onClick={() => {
                props.onNavigate();
                addAccountEmail.value = "";
            }}>
                <UserPlus />
                <span class="ms-2">{t("add_account")}</span>
            </Dropdown.Item>
            <Dropdown.Divider />
            <Dropdown.Item className="d-flex align-items-center" href="/user" onClick={props.onNavigate}>
                <Settings />
                <span class="ms-2">{t("account_settings")}</span>
            </Dropdown.Item>
            <Dropdown.Item className="d-flex align-items-center" onClick={(e: Event) => {
                e.preventDefault();
                props.onLogout();
            }}>
                <LogOut />
                <span class="ms-2">{t("logout")}</span>
            </Dropdown.Item>
            <Dropdown.Item className="d-flex align-items-center" onClick={(e: Event) => {
                e.preventDefault();
                props.onLogoutAll();
            }}>
                <LogOut />
                <span class="ms-2">{t("logout_all_accounts")}</span>
            </Dropdown.Item>
        </Dropdown.Menu>
    </Dropdown>;
}
