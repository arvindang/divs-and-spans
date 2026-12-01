-- OAuth for a workspace's MCP endpoint (/w/<slug>/mcp). Agents register themselves (RFC 7591),
-- a member approves one workspace, and the agent works there as that member.
-- Only SHA-256 hashes of codes, tokens and client secrets are stored.

CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL, -- JSON array
  secret_hash TEXT,            -- null for public clients (PKCE only)
  created_at INTEGER NOT NULL
);

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_tokens_expires ON oauth_tokens(expires_at);
CREATE INDEX oauth_tokens_grant ON oauth_tokens(workspace_id, user_id, client_id);
