import "server-only";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { dataDir, env } from "./env";

/**
 * SQLite via Node's built-in driver (no native deps, works on any OS with Node ≥ 22.13).
 * All tenant-owned tables carry merchant_id; repositories always filter by it.
 */

const MIGRATIONS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS merchants (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    timezone TEXT NOT NULL,
    currency TEXT NOT NULL,
    policy_json TEXT NOT NULL,
    config_json TEXT NOT NULL,
    is_seed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS merchant_integrations (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES merchants(id),
    provider TEXT NOT NULL,
    secret_ref TEXT,
    gateway_id TEXT,
    connection_status TEXT NOT NULL DEFAULT 'NOT_CONFIGURED',
    tools_json TEXT,
    last_checked_at TEXT,
    last_error TEXT,
    UNIQUE (merchant_id, provider)
  );

  CREATE TABLE IF NOT EXISTS catalog_items (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES merchants(id),
    sku TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    category TEXT NOT NULL,
    price_minor INTEGER NOT NULL CHECK (price_minor >= 0),
    currency TEXT NOT NULL,
    stock INTEGER NOT NULL CHECK (stock >= 0),
    attributes_json TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    UNIQUE (merchant_id, sku)
  );

  CREATE TABLE IF NOT EXISTS customer_sessions (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES merchants(id),
    mode TEXT NOT NULL CHECK (mode IN ('BASELINE','PROMISE_AI')),
    anonymous_session_key TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_key ON customer_sessions(anonymous_session_key, merchant_id, mode);

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES merchants(id),
    session_id TEXT NOT NULL REFERENCES customer_sessions(id),
    messages_json TEXT NOT NULL,
    intent_json TEXT,
    offers_json TEXT,
    promise_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS carts (
    session_id TEXT PRIMARY KEY REFERENCES customer_sessions(id),
    merchant_id TEXT NOT NULL REFERENCES merchants(id),
    items_json TEXT NOT NULL,
    delivery_option_id TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS promises (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES merchants(id),
    session_id TEXT NOT NULL REFERENCES customer_sessions(id),
    mode TEXT NOT NULL,
    code TEXT NOT NULL UNIQUE,
    goal TEXT NOT NULL,
    intent_json TEXT,
    terms_json TEXT NOT NULL,
    terms_version INTEGER NOT NULL,
    terms_hash TEXT NOT NULL,
    amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
    currency TEXT NOT NULL,
    deadline_at TEXT,
    timezone TEXT NOT NULL,
    priority TEXT NOT NULL,
    status TEXT NOT NULL,
    payment_mode TEXT NOT NULL,
    buyer_contact_json TEXT,
    approved_at TEXT,
    approved_terms_hash TEXT,
    rescue_spent_minor INTEGER NOT NULL DEFAULT 0,
    delivery_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_promises_merchant ON promises(merchant_id, created_at);

  CREATE TABLE IF NOT EXISTS promise_items (
    id TEXT PRIMARY KEY,
    promise_id TEXT NOT NULL REFERENCES promises(id),
    merchant_id TEXT NOT NULL REFERENCES merchants(id),
    catalog_item_id TEXT NOT NULL,
    sku_snapshot TEXT NOT NULL,
    title_snapshot TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price_minor INTEGER NOT NULL,
    line_total_minor INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES merchants(id),
    promise_id TEXT NOT NULL REFERENCES promises(id),
    provider TEXT NOT NULL,
    external_payment_id TEXT,
    provider_status TEXT,
    confirmation_url TEXT,
    amount_minor INTEGER NOT NULL,
    currency TEXT NOT NULL,
    description TEXT NOT NULL,
    attempt_state TEXT NOT NULL,
    active_lock TEXT UNIQUE,
    raw_response_json TEXT,
    error TEXT,
    check_count INTEGER NOT NULL DEFAULT 0,
    last_checked_at TEXT,
    sent_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_payments_promise ON payments(promise_id);

  CREATE TABLE IF NOT EXISTS refunds (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL REFERENCES merchants(id),
    promise_id TEXT NOT NULL REFERENCES promises(id),
    payment_id TEXT NOT NULL REFERENCES payments(id),
    external_refund_id TEXT,
    provider_status TEXT,
    amount_minor INTEGER NOT NULL,
    reason TEXT NOT NULL,
    state TEXT NOT NULL,
    active_lock TEXT UNIQUE,
    raw_json TEXT,
    error TEXT,
    requested_by TEXT NOT NULL,
    decided_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS agent_runs (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL,
    promise_id TEXT,
    conversation_id TEXT,
    kind TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    input_redacted TEXT NOT NULL,
    output_json TEXT,
    status TEXT NOT NULL,
    error TEXT,
    latency_ms INTEGER,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS agent_actions (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL,
    promise_id TEXT NOT NULL,
    action_type TEXT NOT NULL,
    proposal_json TEXT NOT NULL,
    policy_verdict_json TEXT,
    decision TEXT,
    approval_required INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    decided_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS timeline_events (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL,
    promise_id TEXT,
    event_type TEXT NOT NULL,
    source TEXT NOT NULL,
    simulated INTEGER NOT NULL DEFAULT 0,
    actor TEXT NOT NULL,
    title TEXT NOT NULL,
    metadata_json TEXT,
    occurred_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_timeline_promise ON timeline_events(promise_id, occurred_at);

  CREATE TABLE IF NOT EXISTS experiment_events (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    event_name TEXT NOT NULL,
    event_at TEXT NOT NULL,
    metadata_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_experiment_session ON experiment_events(session_id, event_at);

  CREATE TABLE IF NOT EXISTS mcp_traces (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL,
    promise_id TEXT,
    operation TEXT NOT NULL,
    tool TEXT,
    args_json TEXT,
    result_json TEXT,
    ok INTEGER NOT NULL,
    error TEXT,
    duration_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  `,
  // 2: sales recovery (unpaid orders → analysis → re-issued invoice via MCP create_invoice).
  // No FOREIGN KEYs, like agent_runs / timeline_events: resetDemoData can wipe tables in any order.
  `
  CREATE TABLE IF NOT EXISTS recovery_cases (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL,
    promise_id TEXT,
    promise_code TEXT,
    source TEXT NOT NULL CHECK (source IN ('LOCAL','PROVIDER')),
    external_payment_id TEXT,
    amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
    currency TEXT NOT NULL,
    description TEXT NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    decision_json TEXT,
    plan_json TEXT,
    engine_json TEXT,
    invoice_id TEXT,
    invoice_url TEXT,
    invoice_status TEXT,
    invoice_amount_minor INTEGER CHECK (invoice_amount_minor IS NULL OR invoice_amount_minor >= 0),
    invoice_expires_at TEXT,
    invoice_count INTEGER NOT NULL DEFAULT 0,
    invoice_requested_at TEXT,
    recovered_payment_id TEXT,
    active_lock TEXT UNIQUE,
    check_count INTEGER NOT NULL DEFAULT 0,
    last_checked_at TEXT,
    sent_at TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_recovery_cases_merchant ON recovery_cases(merchant_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_recovery_cases_promise ON recovery_cases(merchant_id, promise_id);
  -- A provider invoice belongs to one case only.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_recovery_cases_invoice ON recovery_cases(invoice_id) WHERE invoice_id IS NOT NULL;
  -- One case per order (a closed case is reopened explicitly, never duplicated).
  CREATE UNIQUE INDEX IF NOT EXISTS idx_recovery_cases_code ON recovery_cases(merchant_id, promise_code) WHERE promise_code IS NOT NULL;
  -- One case per provider payment that is not matched to an order code.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_recovery_cases_ext ON recovery_cases(merchant_id, external_payment_id)
    WHERE external_payment_id IS NOT NULL AND promise_code IS NULL;

  CREATE TABLE IF NOT EXISTS recovery_events (
    id TEXT PRIMARY KEY,
    merchant_id TEXT NOT NULL,
    case_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('LIVE_MCP','LIVE_APP','LLM','SIMULATED','HUMAN','DEMO')),
    title TEXT NOT NULL,
    metadata_json TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_recovery_events_case ON recovery_events(merchant_id, case_id, created_at);
  `,
];

type Global = typeof globalThis & { __promiseOsDb?: DatabaseSync };

/**
 * The connection is cached on globalThis and survives dev hot reloads, but a reloaded db.ts may carry new
 * migrations: the first call of each module instance re-checks schema_migrations (one cheap SELECT).
 */
let migrationsChecked = false;

export function db(): DatabaseSync {
  const g = globalThis as Global;
  if (g.__promiseOsDb) {
    if (!migrationsChecked) {
      migrate(g.__promiseOsDb);
      migrationsChecked = true;
    }
    return g.__promiseOsDb;
  }
  const file = env().DB_PATH ?? path.join(dataDir(), "promise-os.db");
  const database = new DatabaseSync(file);
  database.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(database);
  ensurePaymentIdIndex(database);
  migrationsChecked = true;
  g.__promiseOsDb = database;
  return database;
}

/** Test hook: drop the cached connection (used with DB_PATH=":memory:"). */
export function closeDb() {
  const g = globalThis as Global;
  g.__promiseOsDb?.close();
  g.__promiseOsDb = undefined;
}

function migrate(database: DatabaseSync) {
  database.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const row = database.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null };
  const current = row.v ?? 0;
  for (let i = current; i < MIGRATIONS.length; i++) {
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec(MIGRATIONS[i]);
      database.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(i + 1, nowIso());
      database.exec("COMMIT");
    } catch (e) {
      database.exec("ROLLBACK");
      throw e;
    }
  }
}

/**
 * A provider payment belongs to one attempt only (the services check it in their transactions; this is the
 * database backstop). Idempotent and run on every start instead of as a versioned migration: an old database
 * that already holds a duplicate keeps working (with a warning) instead of failing to open, and gets the index
 * once the duplicate is cleaned up.
 */
function ensurePaymentIdIndex(database: DatabaseSync) {
  try {
    database.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_external_id ON payments(external_payment_id) WHERE external_payment_id IS NOT NULL",
    );
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    console.warn("[db] payments.external_payment_id has duplicates; the UNIQUE index is not created until they are resolved");
  }
}

/**
 * Synchronous write transaction. node:sqlite is synchronous, so no other JS code can
 * interleave inside `fn`; BEGIN IMMEDIATE also guards against other processes.
 */
export function tx<T>(fn: () => T): T {
  const database = db();
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    database.exec("COMMIT");
    return result;
  } catch (e) {
    database.exec("ROLLBACK");
    throw e;
  }
}

export function newId(): string {
  return crypto.randomUUID();
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function json<T>(value: string | null | undefined, fallback: T): T {
  if (value === null || value === undefined || value === "") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function isUniqueViolation(e: unknown): boolean {
  return e instanceof Error && /UNIQUE constraint failed/i.test(e.message);
}
