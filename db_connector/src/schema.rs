// @generated automatically by Diesel CLI.

diesel::table! {
    allowed_users (id) {
        id -> Uuid,
        user_id -> Uuid,
        valid -> Bool,
        name -> Nullable<Varchar>,
        note -> Nullable<Varchar>,
        charger_uid -> Int4,
        charger_id -> Uuid,
        added_at -> Nullable<Timestamp>,
    }
}

diesel::table! {
    authorization_tokens (id) {
        id -> Uuid,
        user_id -> Uuid,
        token -> Varchar,
        use_once -> Bool,
        name -> Varchar,
        created_at -> Timestamp,
        last_used_at -> Nullable<Timestamp>,
    }
}

diesel::table! {
    chargers (id) {
        password -> Varchar,
        management_private -> Varchar,
        charger_pub -> Varchar,
        psk -> Varchar,
        wg_charger_ip -> Inet,
        wg_server_ip -> Inet,
        webinterface_port -> Int4,
        firmware_version -> Varchar,
        name -> Nullable<Bytea>,
        uid -> Int4,
        id -> Uuid,
        last_state_change -> Nullable<Timestamp>,
        device_type -> Nullable<Varchar>,
        mtu -> Nullable<Int4>,
        last_charge_log_upload_hash -> Array<Nullable<Bytea>>,
    }
}

diesel::table! {
    device_grouping_members (id) {
        id -> Uuid,
        grouping_id -> Uuid,
        charger_id -> Uuid,
        added_at -> Timestamp,
    }
}

diesel::table! {
    device_groupings (id) {
        id -> Uuid,
        name -> Varchar,
        user_id -> Uuid,
        is_default -> Bool,
    }
}

diesel::table! {
    email_reverts (id) {
        id -> Uuid,
        user_id -> Uuid,
        email -> Varchar,
        delivery_email -> Nullable<Varchar>,
        created -> Timestamp,
    }
}

diesel::table! {
    recovery_tokens (id) {
        id -> Uuid,
        user_id -> Uuid,
        created -> Int8,
    }
}

diesel::table! {
    refresh_tokens (id) {
        id -> Uuid,
        user_id -> Uuid,
        expiration -> Int8,
    }
}

diesel::table! {
    users (id) {
        id -> Uuid,
        name -> Varchar,
        email -> Varchar,
        #[sql_name = "login-key"]
        login_key -> Varchar,
        email_verified -> Bool,
        secret -> Bytea,
        secret_nonce -> Bytea,
        #[sql_name = "secret-salt"]
        secret_salt -> Bytea,
        #[sql_name = "login-salt"]
        login_salt -> Bytea,
        delivery_email -> Nullable<Varchar>,
        old_email -> Nullable<Varchar>,
        old_delivery_email -> Nullable<Varchar>,
    }
}

diesel::table! {
    verification (id) {
        id -> Uuid,
        user -> Uuid,
        expiration -> Timestamp,
    }
}

diesel::table! {
    wg_keys (id) {
        id -> Uuid,
        user_id -> Uuid,
        charger_pub -> Varchar,
        web_private -> Bytea,
        psk -> Bytea,
        web_address -> Inet,
        charger_address -> Inet,
        connection_no -> Int4,
        charger_id -> Uuid,
    }
}

diesel::joinable!(allowed_users -> chargers (charger_id));
diesel::joinable!(allowed_users -> users (user_id));
diesel::joinable!(authorization_tokens -> users (user_id));
diesel::joinable!(device_grouping_members -> chargers (charger_id));
diesel::joinable!(device_grouping_members -> device_groupings (grouping_id));
diesel::joinable!(device_groupings -> users (user_id));
diesel::joinable!(email_reverts -> users (user_id));
diesel::joinable!(recovery_tokens -> users (user_id));
diesel::joinable!(refresh_tokens -> users (user_id));
diesel::joinable!(verification -> users (user));
diesel::joinable!(wg_keys -> chargers (charger_id));
diesel::joinable!(wg_keys -> users (user_id));

diesel::allow_tables_to_appear_in_same_query!(
    allowed_users,
    authorization_tokens,
    chargers,
    device_grouping_members,
    device_groupings,
    email_reverts,
    recovery_tokens,
    refresh_tokens,
    users,
    verification,
    wg_keys,
);
