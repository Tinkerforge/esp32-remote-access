use diesel::{associations::Identifiable, deserialize::Queryable, prelude::Insertable, Selectable};

#[derive(Debug, Clone, Queryable, Selectable, Insertable, Identifiable, PartialEq)]
#[diesel(table_name = crate::schema::users)]
#[diesel(check_for_backend(diesel::pg::Pg))]
pub struct User {
    pub id: uuid::Uuid,
    pub name: String,
    pub email: String,
    pub login_key: String,
    pub email_verified: bool,
    pub secret: Vec<u8>,
    pub secret_nonce: Vec<u8>,
    pub secret_salt: Vec<u8>,
    pub login_salt: Vec<u8>,
    pub delivery_email: Option<String>,
    pub old_email: Option<String>,
    pub old_delivery_email: Option<String>,
}

impl User {
    /// Whether the current address was set by an email change that is not confirmed yet.
    pub fn email_change_pending(&self) -> bool {
        !self.email_verified && self.old_email.is_some()
    }
}
