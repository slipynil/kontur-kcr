"""Store assistant chat sessions in Client History DB (ADR-0023)."""

from alembic import op

revision = "0002_assistant_sessions"
down_revision = "0001_client_history"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE assistant_sessions (
            id          UUID        PRIMARY KEY,
            user_id     UUID        NOT NULL,
            user_role   TEXT        NOT NULL CHECK (user_role IN ('ADMIN', 'OPERATOR')),
            kcr_code    TEXT        NOT NULL,
            session_key TEXT        NOT NULL CHECK (session_key ~ '^[0-9a-f]{64}$'),
            turns       JSONB       NOT NULL DEFAULT '[]'::jsonb,
            created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
            updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
            CONSTRAINT uq_assistant_sessions_key UNIQUE (kcr_code, user_id, session_key),
            CONSTRAINT ck_assistant_sessions_turns CHECK (jsonb_typeof(turns) = 'array')
        );
        CREATE INDEX idx_assistant_sessions_owner ON assistant_sessions
            (kcr_code, user_id, updated_at DESC, id DESC);
    """)


def downgrade() -> None:
    op.drop_table("assistant_sessions")
