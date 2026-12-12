CREATE TABLE cybion_thread_token_scopes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK(scope IN (
    'messages:read',
    'messages:write',
    'directory:read',
    'conversations:manage',
    'profile:write'
  )),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, scope)
);

CREATE INDEX cybion_thread_token_scopes_user ON cybion_thread_token_scopes(user_id);
