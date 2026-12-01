-- Private files: which workspace each one belongs to, for the gate and the workspace's file list.
-- The file itself lives in its Durable Object, named w/<workspace id>/<file id>.

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX files_workspace ON files(workspace_id, updated_at);
