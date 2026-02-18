import type { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { requireNodeSqlite } from "../memory/sqlite.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS gateway_sessions (
  session_key   TEXT    PRIMARY KEY,
  agent_id      TEXT    NOT NULL,
  title         TEXT,
  updated_at    INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  created_at    INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  message_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_gw_sessions_agent ON gateway_sessions(agent_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gateway_messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key     TEXT    NOT NULL,
  agent_id        TEXT    NOT NULL,
  sequence        INTEGER NOT NULL,
  role            TEXT    NOT NULL,
  content         TEXT    NOT NULL,
  model           TEXT,
  provider        TEXT,
  sender_agent_id TEXT,
  sender_name     TEXT,
  timestamp       INTEGER NOT NULL,
  created_at      INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_gw_messages_seq ON gateway_messages(session_key, sequence);
CREATE INDEX IF NOT EXISTS idx_gw_messages_session ON gateway_messages(session_key, timestamp);
CREATE INDEX IF NOT EXISTS idx_gw_messages_agent ON gateway_messages(agent_id, timestamp);
`;

// ---------------------------------------------------------------------------
// DB open
// ---------------------------------------------------------------------------

function openGatewayDb(): DatabaseSync {
  const { DatabaseSync } = requireNodeSqlite();
  const home = resolveRequiredHomeDir(process.env, os.homedir);
  const dbDir = path.join(home, ".openclaw");
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, "gateway.db");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec(SCHEMA_SQL);
  return db;
}

// ---------------------------------------------------------------------------
// Lazy singleton
// ---------------------------------------------------------------------------

let _gatewayDb: DatabaseSync | null = null;

export function getGatewayDb(): DatabaseSync {
  if (!_gatewayDb) {
    _gatewayDb = openGatewayDb();
  }
  return _gatewayDb;
}

// ---------------------------------------------------------------------------
// Message extraction helpers
// ---------------------------------------------------------------------------

type AnyMessage = Record<string, unknown>;

function extractRole(msg: AnyMessage): string {
  return typeof msg.role === "string" ? msg.role : "unknown";
}
function extractModel(msg: AnyMessage): string | null {
  return typeof msg.model === "string" ? msg.model : null;
}
function extractProvider(msg: AnyMessage): string | null {
  return typeof msg.provider === "string" ? msg.provider : null;
}
function extractSenderAgentId(msg: AnyMessage): string | null {
  return typeof msg.senderAgentId === "string" ? msg.senderAgentId : null;
}
function extractSenderName(msg: AnyMessage): string | null {
  return typeof msg.senderName === "string" ? msg.senderName : null;
}
function extractTimestamp(msg: AnyMessage): number {
  const ts = msg.timestamp;
  if (typeof ts === "number" && Number.isFinite(ts)) {
    return ts;
  }
  return Date.now();
}

// ---------------------------------------------------------------------------
// Core operations (write-only — Phase 1; JSONL is source of truth)
// ---------------------------------------------------------------------------

export function sqliteUpsertSession(
  db: DatabaseSync,
  sessionKey: string,
  agentId: string,
  title?: string,
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO gateway_sessions (session_key, agent_id, title, updated_at, created_at, message_count)
     VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT(session_key) DO UPDATE SET
       updated_at = excluded.updated_at,
       title = COALESCE(excluded.title, title)`,
  ).run(sessionKey, agentId, title ?? null, now, now);
}

export function sqliteAppendMessage(
  db: DatabaseSync,
  sessionKey: string,
  agentId: string,
  message: unknown,
): void {
  const msg = message as AnyMessage;
  const content = JSON.stringify(message);
  const role = extractRole(msg);
  const model = extractModel(msg);
  const provider = extractProvider(msg);
  const senderAgentId = extractSenderAgentId(msg);
  const senderName = extractSenderName(msg);
  const timestamp = extractTimestamp(msg);
  const now = Date.now();

  // Compute next sequence
  const seqRow = db
    .prepare(
      "SELECT COALESCE(MAX(sequence), -1) + 1 AS next_seq FROM gateway_messages WHERE session_key = ?",
    )
    .get(sessionKey) as { next_seq: number } | undefined;
  const sequence = seqRow?.next_seq ?? 0;

  // Insert message
  db.prepare(
    `INSERT INTO gateway_messages
      (session_key, agent_id, sequence, role, content, model, provider, sender_agent_id, sender_name, timestamp, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    sessionKey,
    agentId,
    sequence,
    role,
    content,
    model,
    provider,
    senderAgentId,
    senderName,
    timestamp,
    now,
  );

  // Upsert session row
  db.prepare(
    `INSERT INTO gateway_sessions (session_key, agent_id, updated_at, created_at, message_count)
     VALUES (?, ?, ?, ?, 1)
     ON CONFLICT(session_key) DO UPDATE SET
       updated_at = excluded.updated_at,
       message_count = message_count + 1`,
  ).run(sessionKey, agentId, now, now);
}
