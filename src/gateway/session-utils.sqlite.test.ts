import type { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { requireNodeSqlite } from "../memory/sqlite.js";
import {
  openGatewayDb,
  sqliteAppendMessage,
  sqliteDeleteSession,
  sqliteListSessions,
  sqliteReadMessages,
  sqliteSessionExists,
} from "./session-utils.sqlite.js";

function openTestDb(): DatabaseSync {
  const { DatabaseSync } = requireNodeSqlite();
  // Use in-memory db for tests to avoid touching real gateway.db
  // We call the schema manually since openGatewayDb() resolves ~/.openclaw path
  const schemaSQL = `
    PRAGMA journal_mode=WAL;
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
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSQL);
  return db;
}

describe("session-utils.sqlite", () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = openTestDb();
  });

  afterEach(() => {
    db.close();
  });

  test("sqliteSessionExists returns false for unknown session", () => {
    expect(sqliteSessionExists(db, "nonexistent-session")).toBe(false);
  });

  test("sqliteReadMessages returns empty array for unknown session", () => {
    const msgs = sqliteReadMessages(db, "empty-session");
    expect(msgs).toHaveLength(0);
  });

  test("sqliteAppendMessage inserts message and creates session row", () => {
    const message = {
      role: "user",
      content: "Hello, world!",
      timestamp: Date.now(),
    };

    sqliteAppendMessage(db, "sess-1", "agent-a", message);

    expect(sqliteSessionExists(db, "sess-1")).toBe(true);
    const msgs = sqliteReadMessages(db, "sess-1");
    expect(msgs).toHaveLength(1);
    const first = msgs[0] as { role: string; content: string };
    expect(first.role).toBe("user");
    expect(first.content).toBe("Hello, world!");
  });

  test("sqliteReadMessages returns messages in sequence order", () => {
    const messages = [
      { role: "user", content: "First", timestamp: 1000 },
      { role: "assistant", content: "Second", timestamp: 2000 },
      { role: "user", content: "Third", timestamp: 3000 },
    ];

    for (const msg of messages) {
      sqliteAppendMessage(db, "sess-order", "agent-a", msg);
    }

    const read = sqliteReadMessages(db, "sess-order") as Array<{ role: string; content: string }>;
    expect(read).toHaveLength(3);
    expect(read[0]?.content).toBe("First");
    expect(read[1]?.content).toBe("Second");
    expect(read[2]?.content).toBe("Third");
  });

  test("sqliteAppendMessage extracts model, provider, senderAgentId, senderName", () => {
    const message = {
      role: "assistant",
      content: "Hi",
      model: "gpt-4",
      provider: "openai",
      senderAgentId: "agent-b",
      senderName: "Bob",
      timestamp: Date.now(),
    };

    sqliteAppendMessage(db, "sess-fields", "agent-a", message);

    const row = db
      .prepare(
        "SELECT model, provider, sender_agent_id, sender_name FROM gateway_messages WHERE session_key = ?",
      )
      .get("sess-fields") as {
      model: string;
      provider: string;
      sender_agent_id: string;
      sender_name: string;
    };

    expect(row.model).toBe("gpt-4");
    expect(row.provider).toBe("openai");
    expect(row.sender_agent_id).toBe("agent-b");
    expect(row.sender_name).toBe("Bob");
  });

  test("sqliteAppendMessage increments message_count in session row", () => {
    const msg = { role: "user", content: "x", timestamp: Date.now() };
    sqliteAppendMessage(db, "sess-count", "agent-a", msg);
    sqliteAppendMessage(db, "sess-count", "agent-a", msg);
    sqliteAppendMessage(db, "sess-count", "agent-a", msg);

    const row = db
      .prepare("SELECT message_count FROM gateway_sessions WHERE session_key = ?")
      .get("sess-count") as { message_count: number };

    expect(row.message_count).toBe(3);
  });

  test("sqliteDeleteSession removes messages and session row", () => {
    const msg = { role: "user", content: "delete me", timestamp: Date.now() };
    sqliteAppendMessage(db, "sess-del", "agent-a", msg);
    expect(sqliteSessionExists(db, "sess-del")).toBe(true);

    sqliteDeleteSession(db, "sess-del");
    expect(sqliteSessionExists(db, "sess-del")).toBe(false);
    expect(sqliteReadMessages(db, "sess-del")).toHaveLength(0);
  });

  test("sqliteListSessions returns sessions for agent", () => {
    const msg = { role: "user", content: "hi", timestamp: Date.now() };
    sqliteAppendMessage(db, "sess-a1", "agent-x", msg);
    sqliteAppendMessage(db, "sess-a2", "agent-x", msg);
    sqliteAppendMessage(db, "sess-b1", "agent-y", msg);

    const agentXSessions = sqliteListSessions(db, "agent-x");
    expect(agentXSessions).toHaveLength(2);
    const keys = agentXSessions.map((s) => s.sessionKey);
    expect(keys).toContain("sess-a1");
    expect(keys).toContain("sess-a2");

    const agentYSessions = sqliteListSessions(db, "agent-y");
    expect(agentYSessions).toHaveLength(1);
    expect(agentYSessions[0]?.sessionKey).toBe("sess-b1");
  });

  test("sqliteReadMessages stores full message JSON including all fields", () => {
    const message = {
      role: "assistant",
      content: [{ type: "text", text: "response" }],
      model: "claude-3",
      provider: "anthropic",
      timestamp: 12345,
      customField: "preserved",
    };

    sqliteAppendMessage(db, "sess-json", "agent-a", message);
    const msgs = sqliteReadMessages(db, "sess-json") as Array<Record<string, unknown>>;
    expect(msgs).toHaveLength(1);
    const m = msgs[0];
    expect(m.role).toBe("assistant");
    expect(m.model).toBe("claude-3");
    expect(m.provider).toBe("anthropic");
    expect(m.customField).toBe("preserved");
  });

  test("openGatewayDb creates db file and schema at ~/.openclaw/gateway.db", () => {
    // We just verify the export exists and is callable (don't want to pollute real db)
    // Use a tmp dir override via OPENCLAW_HOME
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-sqlite-test-"));
    const origEnv = process.env.OPENCLAW_HOME;
    try {
      process.env.OPENCLAW_HOME = tmpDir;
      const testDb = openGatewayDb();
      expect(testDb).toBeDefined();

      // Verify schema exists
      const tables = testDb
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all() as Array<{ name: string }>;
      const tableNames = tables.map((t) => t.name);
      expect(tableNames).toContain("gateway_messages");
      expect(tableNames).toContain("gateway_sessions");

      testDb.close();
    } finally {
      if (origEnv !== undefined) {
        process.env.OPENCLAW_HOME = origEnv;
      } else {
        delete process.env.OPENCLAW_HOME;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
