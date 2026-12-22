CREATE TABLE email_reverts (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    email VARCHAR NOT NULL,
    delivery_email VARCHAR,
    created TIMESTAMP NOT NULL
);
