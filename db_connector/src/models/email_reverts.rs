use diesel::prelude::*;
use uuid::Uuid;

#[derive(Debug, Clone, Queryable, Selectable, Insertable, Identifiable)]
#[diesel(table_name = crate::schema::email_reverts)]
#[diesel(check_for_backend(diesel::pg::Pg))]
pub struct EmailRevert {
    pub id: Uuid,
    pub user_id: Uuid,
    pub email: String,
    pub delivery_email: Option<String>,
    pub created: chrono::NaiveDateTime,
}
