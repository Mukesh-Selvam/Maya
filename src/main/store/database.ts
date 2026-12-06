import { constants, copyFileSync, existsSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { resolve } from 'node:path'
import Database from 'better-sqlite3'
import {
  AuditVerificationSchema,
  SettingsSchema,
  type AuditVerification,
  type Settings
} from '../../shared/settings'
import { z } from 'zod'
import {
  CodeAgentTaskIdSchema,
  CodeAgentTaskSchema,
  type CodeAgentTask
} from '../../shared/code-agent'
import { redactCodeAgentSecrets, sanitizeCodeAgentText } from '../../shared/code-agent-output'
import {
  CONVERSATION_LIMITS,
  ConversationBranchSchema,
  ConversationCompletionSchema,
  ConversationBranchKindSchema,
  ConversationMessageSchema,
  ConversationSourceSchema,
  ConversationSummarySchema,
  type ConversationCompletion,
  type ConversationBranch,
  type ConversationBranchKind,
  type ConversationMessage,
  type ConversationSource,
  type ConversationSummary
} from '../../shared/conversation'
import {
  UntrustedContentSourceSchema,
  type UntrustedContentSource
} from '../../shared/untrusted-content'
import {
  OpenAICompatibleProviderConfigSchema,
  type OpenAICompatibleProviderConfig
} from '../../shared/gateway'

const GENESIS_HASH = '0'.repeat(64)

const migrations = [
  {
    version: 1,
    sql: `
      CREATE TABLE settings (
        key TEXT PRIMARY KEY NOT NULL,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE conversations (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE messages (
        id TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX messages_conversation_created_at
        ON messages(conversation_id, created_at);

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE audit_log (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        action TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        previous_hash TEXT NOT NULL,
        entry_hash TEXT NOT NULL UNIQUE
      );

      CREATE TRIGGER audit_log_prevent_update
        BEFORE UPDATE ON audit_log
        BEGIN
          SELECT RAISE(ABORT, 'audit_log is append-only');
        END;

      CREATE TRIGGER audit_log_prevent_delete
        BEFORE DELETE ON audit_log
        BEGIN
          SELECT RAISE(ABORT, 'audit_log is append-only');
        END;
    `
  },
  {
    version: 2,
    sql: `
      CREATE TABLE gateway_keys (
        id TEXT PRIMARY KEY NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('gemini')),
        label TEXT NOT NULL,
        encrypted_secret BLOB,
        masked_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('disabled', 'enabled', 'revoked')),
        health TEXT NOT NULL CHECK (health IN ('unknown', 'healthy', 'invalid', 'unavailable')),
        monthly_budget_nano_usd INTEGER NOT NULL DEFAULT 0 CHECK (monthly_budget_nano_usd >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_validated_at TEXT,
        revoked_at TEXT
      );

      CREATE TABLE gateway_requests (
        id TEXT PRIMARY KEY NOT NULL,
        created_at TEXT NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('gemini', 'ollama')),
        model TEXT NOT NULL,
        key_id TEXT REFERENCES gateway_keys(id) ON DELETE SET NULL,
        tool TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
        output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
        cost_nano_usd INTEGER NOT NULL DEFAULT 0 CHECK (cost_nano_usd >= 0),
        latency_ms INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
        status TEXT NOT NULL CHECK (status IN ('success', 'failed', 'blocked', 'cached')),
        error_code TEXT
      );

      CREATE INDEX gateway_requests_created_at
        ON gateway_requests(created_at DESC);
      CREATE INDEX gateway_requests_key_created_at
        ON gateway_requests(key_id, created_at);
    `
  },
  {
    version: 3,
    sql: `
      CREATE TABLE approved_folders (
        id TEXT PRIMARY KEY NOT NULL,
        label TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        added_at TEXT NOT NULL
      );

      CREATE TABLE tool_jobs (
        id TEXT PRIMARY KEY NOT NULL,
        task_id TEXT NOT NULL,
        tool_id TEXT NOT NULL,
        action_id TEXT NOT NULL,
        params_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
        attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
        max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
        timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
        result_json TEXT,
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX tool_jobs_status_created_at ON tool_jobs(status, created_at);

      CREATE TABLE reminders (
        id TEXT PRIMARY KEY NOT NULL,
        task_id TEXT NOT NULL,
        title TEXT NOT NULL,
        remind_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('scheduled', 'delivered', 'cancelled')),
        created_at TEXT NOT NULL
      );

      CREATE INDEX reminders_status_remind_at ON reminders(status, remind_at);
    `
  },
  {
    version: 4,
    sql: `
      CREATE TABLE brain_memories (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('short-term', 'long-term', 'episodic')),
        content TEXT NOT NULL,
        embedding BLOB NOT NULL,
        embedding_dimension INTEGER NOT NULL CHECK (embedding_dimension > 0),
        source_task_id TEXT,
        session_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX brain_memories_kind_created_at
        ON brain_memories(kind, created_at DESC);
      CREATE INDEX brain_memories_session_created_at
        ON brain_memories(session_id, created_at DESC);
    `
  },
  {
    version: 5,
    sql: `
      ALTER TABLE brain_memories
        ADD COLUMN embedding_model TEXT NOT NULL DEFAULT 'nomic-embed-text'
        CHECK (length(embedding_model) BETWEEN 1 AND 128);

      CREATE INDEX brain_memories_embedding_model_created_at
        ON brain_memories(embedding_model, created_at DESC);
    `
  },
  {
    version: 6,
    sql: `
      CREATE TABLE code_agent_task_history (
        id TEXT PRIMARY KEY NOT NULL,
        adapter_id TEXT NOT NULL,
        cli_name TEXT NOT NULL,
        workspace_name TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        executable_path TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN ('queued', 'running', 'cancelling', 'finished', 'failed', 'killed')
        ),
        started_at TEXT NOT NULL,
        ended_at TEXT,
        exit_code INTEGER,
        timeout_ms INTEGER NOT NULL CHECK (timeout_ms > 0),
        max_output_bytes INTEGER NOT NULL CHECK (max_output_bytes > 0),
        max_memory_bytes INTEGER NOT NULL CHECK (max_memory_bytes > 0),
        isolation_verified INTEGER NOT NULL CHECK (isolation_verified IN (0, 1)),
        output_truncated INTEGER NOT NULL CHECK (output_truncated IN (0, 1)),
        save_redacted_output INTEGER NOT NULL CHECK (save_redacted_output IN (0, 1)),
        redacted_output TEXT
      );

      CREATE INDEX code_agent_task_history_started_at
        ON code_agent_task_history(started_at DESC);
    `
  },
  {
    version: 7,
    sql: `
      ALTER TABLE brain_memories
        ADD COLUMN source TEXT NOT NULL DEFAULT 'typed'
        CHECK (source IN ('typed', 'voice'));
    `
  },
  {
    version: 8,
    sql: `
      ALTER TABLE gateway_requests RENAME TO gateway_requests_old;

      CREATE TABLE gateway_requests (
        id TEXT PRIMARY KEY NOT NULL,
        created_at TEXT NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('gemini', 'ollama')),
        model TEXT NOT NULL,
        key_id TEXT REFERENCES gateway_keys(id) ON DELETE SET NULL,
        tool TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
        output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
        cost_nano_usd INTEGER NOT NULL DEFAULT 0 CHECK (cost_nano_usd >= 0),
        latency_ms INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
        status TEXT NOT NULL CHECK (status IN ('success', 'failed', 'blocked', 'cached', 'cancelled')),
        error_code TEXT
      );

      INSERT INTO gateway_requests
        (id, created_at, provider, model, key_id, tool, input_tokens, output_tokens,
         cost_nano_usd, latency_ms, status, error_code)
      SELECT id, created_at, provider, model, key_id, tool, input_tokens, output_tokens,
             cost_nano_usd, latency_ms, status, error_code
      FROM gateway_requests_old;

      DROP TABLE gateway_requests_old;

      CREATE INDEX gateway_requests_created_at
        ON gateway_requests(created_at DESC);
      CREATE INDEX gateway_requests_key_created_at
        ON gateway_requests(key_id, created_at);
    `
  },
  {
    version: 9,
    sql: `
      ALTER TABLE conversations ADD COLUMN archived_at TEXT;
      ALTER TABLE messages
        ADD COLUMN source TEXT NOT NULL DEFAULT 'typed'
        CHECK (source IN ('typed', 'voice'));
      ALTER TABLE messages
        ADD COLUMN completion_state TEXT NOT NULL DEFAULT 'complete'
        CHECK (completion_state IN ('complete', 'streaming', 'stopped', 'incomplete'));

      CREATE INDEX conversations_updated_at
        ON conversations(archived_at, updated_at DESC);

      CREATE TRIGGER conversations_limit_insert
        BEFORE INSERT ON conversations
        WHEN (SELECT count(*) FROM conversations) >= 500
        BEGIN
          SELECT RAISE(ABORT, 'The conversation limit has been reached.');
        END;

      CREATE TRIGGER conversations_title_limit_insert
        BEFORE INSERT ON conversations
        WHEN length(NEW.title) > 120
        BEGIN
          SELECT RAISE(ABORT, 'Conversation titles cannot exceed 120 characters.');
        END;

      CREATE TRIGGER conversations_title_limit_update
        BEFORE UPDATE OF title ON conversations
        WHEN length(NEW.title) > 120
        BEGIN
          SELECT RAISE(ABORT, 'Conversation titles cannot exceed 120 characters.');
        END;

      CREATE TRIGGER messages_limits_insert
        BEFORE INSERT ON messages
        WHEN length(NEW.content) > 100000
          OR (SELECT count(*) FROM messages WHERE conversation_id = NEW.conversation_id) >= 500
          OR (SELECT coalesce(sum(length(content)), 0) FROM messages) + length(NEW.content) > 20000000
        BEGIN
          SELECT RAISE(ABORT, 'Conversation message storage limit exceeded.');
        END;

      CREATE TRIGGER messages_limits_update
        BEFORE UPDATE OF content ON messages
        WHEN length(NEW.content) > 100000
          OR (SELECT coalesce(sum(length(content)), 0) FROM messages WHERE id <> NEW.id)
               + length(NEW.content) > 20000000
        BEGIN
          SELECT RAISE(ABORT, 'Conversation message storage limit exceeded.');
        END;
    `
  },
  {
    version: 10,
    sql: `
      PRAGMA defer_foreign_keys = ON;
      ALTER TABLE gateway_requests RENAME TO gateway_requests_old;
      ALTER TABLE gateway_keys RENAME TO gateway_keys_old;

      CREATE TABLE gateway_keys (
        id TEXT PRIMARY KEY NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('gemini', 'openai-compatible')),
        origin TEXT,
        label TEXT NOT NULL,
        encrypted_secret BLOB,
        masked_key TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('disabled', 'enabled', 'revoked')),
        health TEXT NOT NULL CHECK (health IN ('unknown', 'healthy', 'invalid', 'unavailable')),
        monthly_budget_nano_usd INTEGER NOT NULL DEFAULT 0 CHECK (monthly_budget_nano_usd >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_validated_at TEXT,
        revoked_at TEXT,
        CHECK (
          (provider = 'gemini' AND origin IS NULL) OR
          (provider = 'openai-compatible' AND origin IS NOT NULL)
        )
      );

      INSERT INTO gateway_keys
        (id, provider, origin, label, encrypted_secret, masked_key, status, health,
         monthly_budget_nano_usd, created_at, updated_at, last_validated_at, revoked_at)
      SELECT id, provider, NULL, label, encrypted_secret, masked_key, status, health,
             monthly_budget_nano_usd, created_at, updated_at, last_validated_at, revoked_at
      FROM gateway_keys_old;

      CREATE TABLE gateway_requests (
        id TEXT PRIMARY KEY NOT NULL,
        created_at TEXT NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('gemini', 'ollama', 'openai-compatible')),
        model TEXT NOT NULL,
        key_id TEXT REFERENCES gateway_keys(id) ON DELETE SET NULL,
        tool TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
        output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
        usage_source TEXT NOT NULL DEFAULT 'reported'
          CHECK (usage_source IN ('reported', 'estimate')),
        cost_nano_usd INTEGER NOT NULL DEFAULT 0 CHECK (cost_nano_usd >= 0),
        latency_ms INTEGER NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
        status TEXT NOT NULL CHECK (status IN ('success', 'failed', 'blocked', 'cached', 'cancelled')),
        error_code TEXT
      );

      INSERT INTO gateway_requests
        (id, created_at, provider, model, key_id, tool, input_tokens, output_tokens,
         usage_source, cost_nano_usd, latency_ms, status, error_code)
      SELECT id, created_at, provider, model, key_id, tool, input_tokens, output_tokens,
             'reported', cost_nano_usd, latency_ms, status, error_code
      FROM gateway_requests_old;

      DROP TABLE gateway_requests_old;
      DROP TABLE gateway_keys_old;

      CREATE INDEX gateway_requests_created_at
        ON gateway_requests(created_at DESC);
      CREATE INDEX gateway_requests_key_created_at
        ON gateway_requests(key_id, created_at);

      CREATE TABLE gateway_provider_config (
        provider TEXT PRIMARY KEY NOT NULL CHECK (provider = 'openai-compatible'),
        endpoint_url TEXT NOT NULL CHECK (length(endpoint_url) <= 2048),
        origin TEXT NOT NULL CHECK (length(origin) <= 512),
        model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 128),
        private_address_confirmation TEXT,
        input_price_nano_usd_per_million INTEGER
          CHECK (input_price_nano_usd_per_million IS NULL OR input_price_nano_usd_per_million > 0),
        output_price_nano_usd_per_million INTEGER
          CHECK (output_price_nano_usd_per_million IS NULL OR output_price_nano_usd_per_million > 0),
        updated_at TEXT NOT NULL
      );
    `
  },
  {
    version: 11,
    sql: `
      ALTER TABLE gateway_provider_config RENAME TO gateway_provider_config_old;

      CREATE TABLE gateway_provider_config (
        provider TEXT PRIMARY KEY NOT NULL CHECK (provider = 'openai-compatible'),
        endpoint_url TEXT NOT NULL CHECK (length(endpoint_url) <= 2048),
        origin TEXT NOT NULL CHECK (length(origin) <= 512),
        model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 128),
        private_address_confirmation TEXT,
        input_price_nano_usd_per_million INTEGER
          CHECK (input_price_nano_usd_per_million IS NULL OR input_price_nano_usd_per_million >= 0),
        output_price_nano_usd_per_million INTEGER
          CHECK (output_price_nano_usd_per_million IS NULL OR output_price_nano_usd_per_million >= 0),
        updated_at TEXT NOT NULL
      );

      INSERT INTO gateway_provider_config
        (provider, endpoint_url, origin, model_id, private_address_confirmation,
         input_price_nano_usd_per_million, output_price_nano_usd_per_million, updated_at)
      SELECT provider, endpoint_url, origin, model_id, private_address_confirmation,
             input_price_nano_usd_per_million, output_price_nano_usd_per_million, updated_at
      FROM gateway_provider_config_old;

      DROP TABLE gateway_provider_config_old;
    `
  },
  {
    version: 12,
    sql: `
      ALTER TABLE gateway_provider_config RENAME TO gateway_provider_config_old;

      CREATE TABLE gateway_provider_config (
        provider TEXT PRIMARY KEY NOT NULL CHECK (provider = 'openai-compatible'),
        endpoint_url TEXT NOT NULL CHECK (length(endpoint_url) <= 2048),
        origin TEXT NOT NULL CHECK (length(origin) <= 512),
        model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 128),
        private_address_confirmation TEXT,
        free_not_billed INTEGER NOT NULL DEFAULT 0 CHECK (free_not_billed IN (0, 1)),
        input_price_nano_usd_per_million INTEGER
          CHECK (input_price_nano_usd_per_million IS NULL OR input_price_nano_usd_per_million > 0),
        output_price_nano_usd_per_million INTEGER
          CHECK (output_price_nano_usd_per_million IS NULL OR output_price_nano_usd_per_million > 0),
        updated_at TEXT NOT NULL,
        CHECK (
          free_not_billed = 0 OR
          (input_price_nano_usd_per_million IS NULL AND
           output_price_nano_usd_per_million IS NULL)
        )
      );

      INSERT INTO gateway_provider_config
        (provider, endpoint_url, origin, model_id, private_address_confirmation,
         free_not_billed, input_price_nano_usd_per_million,
         output_price_nano_usd_per_million, updated_at)
      SELECT provider, endpoint_url, origin, model_id, private_address_confirmation,
             CASE WHEN input_price_nano_usd_per_million = 0
                        AND output_price_nano_usd_per_million = 0 THEN 1 ELSE 0 END,
             CASE WHEN input_price_nano_usd_per_million > 0
                        OR output_price_nano_usd_per_million > 0
                  THEN CASE WHEN input_price_nano_usd_per_million > 0
                            THEN input_price_nano_usd_per_million ELSE NULL END
                  ELSE NULL END,
             CASE WHEN input_price_nano_usd_per_million > 0
                        OR output_price_nano_usd_per_million > 0
                  THEN CASE WHEN output_price_nano_usd_per_million > 0
                            THEN output_price_nano_usd_per_million ELSE NULL END
                  ELSE NULL END,
             updated_at
      FROM gateway_provider_config_old;

      DROP TABLE gateway_provider_config_old;

      ALTER TABLE gateway_requests
        ADD COLUMN not_billed_by_provider INTEGER NOT NULL DEFAULT 0
        CHECK (not_billed_by_provider IN (0, 1));
    `
  },
  {
    version: 13,
    sql: `
      ALTER TABLE brain_memories RENAME TO brain_memories_with_required_embeddings;

      CREATE TABLE brain_memories (
        id TEXT PRIMARY KEY NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('short-term', 'long-term', 'episodic')),
        content TEXT NOT NULL,
        embedding BLOB,
        embedding_dimension INTEGER CHECK (embedding_dimension IS NULL OR embedding_dimension > 0),
        source_task_id TEXT,
        session_id TEXT,
        created_at TEXT NOT NULL,
        embedding_model TEXT
          CHECK (embedding_model IS NULL OR length(embedding_model) BETWEEN 1 AND 128),
        source TEXT NOT NULL DEFAULT 'typed'
          CHECK (source IN ('typed', 'voice')),
        CHECK (
          (embedding IS NULL AND embedding_dimension IS NULL AND embedding_model IS NULL) OR
          (embedding IS NOT NULL AND embedding_dimension IS NOT NULL AND embedding_model IS NOT NULL)
        )
      );

      INSERT INTO brain_memories
        (id, kind, content, embedding, embedding_dimension, source_task_id,
         session_id, created_at, embedding_model, source)
      SELECT id, kind, content, embedding, embedding_dimension, source_task_id,
             session_id, created_at, embedding_model, source
      FROM brain_memories_with_required_embeddings;

      DROP TABLE brain_memories_with_required_embeddings;

      CREATE INDEX brain_memories_kind_created_at
        ON brain_memories(kind, created_at DESC);
      CREATE INDEX brain_memories_session_created_at
        ON brain_memories(session_id, created_at DESC);
      CREATE INDEX brain_memories_embedding_model_created_at
        ON brain_memories(embedding_model, created_at DESC);
    `
  },
  {
    version: 14,
    sql: `
      CREATE TABLE gateway_provider_consents (
        provider TEXT NOT NULL CHECK (provider IN ('gemini', 'openai-compatible')),
        origin TEXT NOT NULL CHECK (length(origin) <= 512),
        model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 128),
        granted_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        PRIMARY KEY (provider, origin, model_id)
      );
    `
  },
  {
    version: 15,
    sql: `
      ALTER TABLE gateway_provider_consents
        ADD COLUMN last_observed_at TEXT NOT NULL DEFAULT '';
      UPDATE gateway_provider_consents
        SET last_observed_at = granted_at
        WHERE last_observed_at = '';
    `
  },
  {
    version: 16,
    sql: `
      CREATE TABLE IF NOT EXISTS conversation_pins (
        conversation_id TEXT PRIMARY KEY NOT NULL
          REFERENCES conversations(id) ON DELETE CASCADE,
        pinned_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS conversation_pins_pinned_at
        ON conversation_pins(pinned_at DESC);
    `
  },
  {
    version: 17,
    sql: `
      CREATE TABLE IF NOT EXISTS conversation_message_provenance (
        message_id TEXT PRIMARY KEY NOT NULL
          REFERENCES messages(id) ON DELETE CASCADE,
        known INTEGER NOT NULL CHECK (known IN (0, 1)),
        source_types_json TEXT NOT NULL
      );

      INSERT OR IGNORE INTO conversation_message_provenance
        (message_id, known, source_types_json)
      SELECT id, 0, '[]' FROM messages WHERE role = 'user';

      CREATE TABLE IF NOT EXISTS conversation_branches (
        conversation_id TEXT PRIMARY KEY NOT NULL
          REFERENCES conversations(id) ON DELETE CASCADE,
        root_conversation_id TEXT NOT NULL
          REFERENCES conversations(id) ON DELETE CASCADE,
        parent_conversation_id TEXT NOT NULL
          REFERENCES conversations(id) ON DELETE CASCADE,
        anchor_message_id TEXT NOT NULL
          REFERENCES messages(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('edit', 'regenerate')),
        depth INTEGER NOT NULL CHECK (depth BETWEEN 1 AND 5),
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS conversation_branches_root
        ON conversation_branches(root_conversation_id, created_at, conversation_id);

      CREATE TRIGGER IF NOT EXISTS delete_conversation_branches_on_parent_delete
        BEFORE DELETE ON conversations
        BEGIN
          DELETE FROM conversations
          WHERE id IN (
            SELECT conversation_id FROM conversation_branches
            WHERE parent_conversation_id = OLD.id
          );
        END;

      CREATE TRIGGER IF NOT EXISTS delete_conversation_branches_on_anchor_delete
        BEFORE DELETE ON messages
        BEGIN
          DELETE FROM conversations
          WHERE id IN (
            SELECT conversation_id FROM conversation_branches
            WHERE anchor_message_id = OLD.id
          );
        END;
    `
  }
] as const

export const CURRENT_SCHEMA_VERSION = migrations.at(-1)?.version ?? 0

interface SettingRow {
  value_json: string
}

interface LastEntryRow {
  sequence: number
  entry_hash: string
}

interface AuditRow {
  sequence: number
  created_at: string
  action: string
  payload_json: string
  previous_hash: string
  entry_hash: string
}

interface CodeAgentTaskRow {
  id: string
  adapter_id: string
  cli_name: string
  workspace_name: string
  workspace_path: string
  executable_path: string
  status: string
  started_at: string
  ended_at: string | null
  exit_code: number | null
  timeout_ms: number
  max_output_bytes: number
  max_memory_bytes: number
  isolation_verified: number
  output_truncated: number
  save_redacted_output: number
}

export interface StoredGatewayKey {
  id: string
  provider: 'gemini' | 'openai-compatible'
  origin: string | null
  label: string
  encryptedSecret: Buffer | null
  maskedKey: string
  status: 'disabled' | 'enabled' | 'revoked'
  health: 'unknown' | 'healthy' | 'invalid' | 'unavailable'
  monthlyBudgetNanoUsd: number
  createdAt: string
  lastValidatedAt: string | null
}

export interface StoredGatewayProviderConsent {
  provider: 'gemini' | 'openai-compatible'
  origin: string
  modelId: string
  grantedAt: string
  expiresAt: string
  lastObservedAt: string
  revokedAt: string | null
}

export interface GatewayRequestRecord {
  id: string
  createdAt: string
  provider: 'gemini' | 'ollama' | 'openai-compatible'
  model: string
  keyId: string | null
  tool: string
  inputTokens: number
  outputTokens: number
  usageSource?: 'reported' | 'estimate'
  notBilledByProvider?: boolean
  costNanoUsd: number
  latencyMs: number
  status: 'success' | 'failed' | 'blocked' | 'cached' | 'cancelled'
  errorCode: string | null
}

export interface StoredApprovedFolder {
  id: string
  label: string
  path: string
  addedAt: string
}

export type ToolJobStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface StoredToolJob {
  id: string
  taskId: string
  toolId: string
  actionId: string
  paramsJson: string
  status: ToolJobStatus
  attempt: number
  maxAttempts: number
  timeoutMs: number
  resultJson: string | null
  errorCode: string | null
  createdAt: string
  updatedAt: string
}

export interface StoredReminder {
  id: string
  taskId: string
  title: string
  remindAt: string
  status: 'scheduled' | 'delivered' | 'cancelled'
  createdAt: string
}

export interface StoredBrainMemory {
  id: string
  kind: 'short-term' | 'long-term' | 'episodic'
  source: 'typed' | 'voice'
  content: string
  embedding: Buffer | null
  embeddingDimension: number | null
  embeddingModel: string | null
  sourceTaskId: string | null
  sessionId: string | null
  createdAt: string
}

interface GatewayKeyRow {
  id: string
  provider: StoredGatewayKey['provider']
  origin: string | null
  label: string
  encrypted_secret: Buffer | null
  masked_key: string
  status: StoredGatewayKey['status']
  health: StoredGatewayKey['health']
  monthly_budget_nano_usd: number
  created_at: string
  last_validated_at: string | null
}

interface GatewayRequestRow {
  id: string
  created_at: string
  provider: GatewayRequestRecord['provider']
  model: string
  key_id: string | null
  tool: string
  input_tokens: number
  output_tokens: number
  usage_source: 'reported' | 'estimate'
  not_billed_by_provider: number
  cost_nano_usd: number
  latency_ms: number
  status: GatewayRequestRecord['status']
  error_code: string | null
}

interface GatewayDailyCostRow {
  date: string
  cost_nano_usd: number
}

interface GatewayCostGroupRow {
  id: string
  label: string
  cost_nano_usd: number
  not_billed_by_provider: number
}

interface ApprovedFolderRow {
  id: string
  label: string
  path: string
  added_at: string
}

interface ToolJobRow {
  id: string
  task_id: string
  tool_id: string
  action_id: string
  params_json: string
  status: ToolJobStatus
  attempt: number
  max_attempts: number
  timeout_ms: number
  result_json: string | null
  error_code: string | null
  created_at: string
  updated_at: string
}

interface ReminderRow {
  id: string
  task_id: string
  title: string
  remind_at: string
  status: StoredReminder['status']
  created_at: string
}

interface BrainMemoryRow {
  id: string
  kind: StoredBrainMemory['kind']
  source: StoredBrainMemory['source']
  content: string
  embedding: Buffer | null
  embedding_dimension: number | null
  embedding_model: string | null
  source_task_id: string | null
  session_id: string | null
  created_at: string
}

interface ConversationRow {
  id: string
  title: string
  preview: string | null
  created_at: string
  updated_at: string
  archived_at: string | null
  pinned: number
  message_count: number
}

interface ConversationMessageRow {
  id: string
  conversation_id: string
  role: 'user' | 'assistant'
  content: string
  source: ConversationSource
  completion_state: ConversationCompletion
  created_at: string
}

interface ConversationBranchRow {
  conversation_id: string
  root_conversation_id: string
  parent_conversation_id: string
  anchor_message_id: string
  kind: ConversationBranchKind
  depth: number
  created_at: string
}

interface ConversationMessageProvenance {
  known: boolean
  sourceTypes: UntrustedContentSource[]
}

export interface CreatedConversationBranch {
  conversation: ConversationSummary
  untrustedSources: UntrustedContentSource[]
  userMessage: string
}

export interface GatewayCostGroups {
  byProvider: Array<{
    id: string
    label: string
    costNanoUsd: number
    notBilledByProvider: boolean
  }>
  byTool: Array<{
    id: string
    label: string
    costNanoUsd: number
    notBilledByProvider: boolean
  }>
  byKey: Array<{
    id: string
    label: string
    costNanoUsd: number
    notBilledByProvider: boolean
  }>
}

export type AuditPayload = Record<string, string | number | boolean | null>

export interface StoredAuditEntry {
  id: string
  createdAt: string
  action: string
  payload: AuditPayload
}

const AuditPayloadSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()])
)

function hashEntry(entry: Omit<AuditRow, 'entry_hash'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        entry.sequence,
        entry.created_at,
        entry.action,
        entry.payload_json,
        entry.previous_hash
      ])
    )
    .digest('hex')
}

function appendAuditEntry(
  database: Database.Database,
  action: string,
  payload: AuditPayload
): void {
  const lastEntry = database
    .prepare('SELECT sequence, entry_hash FROM audit_log ORDER BY sequence DESC LIMIT 1')
    .get() as LastEntryRow | undefined
  const entry = {
    sequence: (lastEntry?.sequence ?? 0) + 1,
    created_at: new Date().toISOString(),
    action,
    payload_json: JSON.stringify(payload),
    previous_hash: lastEntry?.entry_hash ?? GENESIS_HASH
  }

  database
    .prepare(
      `INSERT INTO audit_log
        (sequence, created_at, action, payload_json, previous_hash, entry_hash)
       VALUES (@sequence, @created_at, @action, @payload_json, @previous_hash, @entry_hash)`
    )
    .run({ ...entry, entry_hash: hashEntry(entry) })
}

function backupBeforeBranchMigration(database: Database.Database, databasePath: string): void {
  if (databasePath === ':memory:' || databasePath.startsWith('file:')) {
    throw new Error(
      'A file-backed database is required before applying conversation branch migration.'
    )
  }
  const sourcePath = resolve(databasePath)
  if (!existsSync(sourcePath)) {
    throw new Error('The conversation database could not be backed up before migration.')
  }
  const checkpoint = database.pragma('wal_checkpoint(TRUNCATE)') as
    Array<{ busy: number }> | undefined
  if (!checkpoint || checkpoint.some(({ busy }) => busy !== 0)) {
    throw new Error('SQLite could not checkpoint the conversation database before migration.')
  }
  const backupPath = `${sourcePath}.pre-v17-${Date.now()}-${randomUUID()}.bak`
  copyFileSync(sourcePath, backupPath, constants.COPYFILE_EXCL)
}

function runMigrations(database: Database.Database, databasePath: string): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY NOT NULL,
      applied_at TEXT NOT NULL
    )
  `)

  for (const migration of migrations) {
    const applied = database
      .prepare('SELECT 1 FROM schema_migrations WHERE version = ?')
      .get(migration.version)

    if (applied) continue

    if (migration.version === 17) backupBeforeBranchMigration(database, databasePath)

    database.transaction(() => {
      database.exec(migration.sql)
      database
        .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(migration.version, new Date().toISOString())
    })()
  }
}

export function migrateDatabaseFile(databasePath: string): void {
  const database = new Database(databasePath)
  try {
    database.pragma('foreign_keys = ON')
    database.pragma('recursive_triggers = ON')
    database.pragma('journal_mode = WAL')
    database.pragma('secure_delete = ON')
    runMigrations(database, databasePath)
  } finally {
    database.close()
  }
}

export class LocalStore {
  private database: Database.Database
  private readonly databasePath: string

  constructor(databasePath: string) {
    this.databasePath = databasePath
    this.database = this.openDatabase()
    this.markInterruptedConversationResponses()
  }

  reopen(): void {
    if (this.database.open) throw new Error('The local database is already open.')
    this.database = this.openDatabase()
    this.markInterruptedConversationResponses()
  }

  get isOpen(): boolean {
    return this.database.open
  }

  private openDatabase(): Database.Database {
    const database = new Database(this.databasePath)
    try {
      database.pragma('foreign_keys = ON')
      database.pragma('recursive_triggers = ON')
      database.pragma('journal_mode = WAL')
      database.pragma('secure_delete = ON')
      runMigrations(database, this.databasePath)
    } catch (error) {
      database.close()
      throw error
    }

    return database
  }

  initializeSettings(
    defaults: Pick<Settings, 'startWithWindows'> & Partial<Omit<Settings, 'startWithWindows'>>
  ): Settings {
    const settings = SettingsSchema.parse(defaults)
    const insertSetting = this.database.prepare(
      'INSERT OR IGNORE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)'
    )
    const now = new Date().toISOString()
    for (const key of [
      'startWithWindows',
      'killSwitchHotkey',
      'muteHotkey',
      'microphoneDeviceId',
      'rememberVoiceChatInMemory'
    ] as const) {
      insertSetting.run(key, JSON.stringify(settings[key]), now)
    }
    return this.getSettings()
  }

  getSettings(): Settings {
    const getValue = (key: string): unknown => {
      const row = this.database
        .prepare('SELECT value_json FROM settings WHERE key = ?')
        .get(key) as SettingRow | undefined
      return row ? JSON.parse(row.value_json) : undefined
    }
    return SettingsSchema.parse({
      startWithWindows: getValue('startWithWindows') ?? false,
      killSwitchHotkey: getValue('killSwitchHotkey'),
      muteHotkey: getValue('muteHotkey'),
      microphoneDeviceId: getValue('microphoneDeviceId') ?? null,
      rememberVoiceChatInMemory: getValue('rememberVoiceChatInMemory') ?? false
    })
  }

  saveSettings(settings: Settings): Settings {
    const validatedSettings = SettingsSchema.parse(settings)
    const currentSettings = this.getSettings()
    const settingKeys = [
      'startWithWindows',
      'killSwitchHotkey',
      'muteHotkey',
      'microphoneDeviceId',
      'rememberVoiceChatInMemory'
    ] as const
    const changedKeys = settingKeys.filter((key) => currentSettings[key] !== validatedSettings[key])
    if (changedKeys.length === 0) return currentSettings

    const save = this.database.transaction(() => {
      const updateSetting = this.database.prepare(
        `INSERT INTO settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`
      )
      const now = new Date().toISOString()
      for (const key of changedKeys) {
        updateSetting.run(key, JSON.stringify(validatedSettings[key]), now)
      }
      appendAuditEntry(
        this.database,
        'settings.updated',
        Object.fromEntries(changedKeys.map((key) => [key, validatedSettings[key]]))
      )
    })

    save()
    return this.getSettings()
  }

  verifyAuditLog(): AuditVerification {
    const entries = this.database
      .prepare(
        `SELECT sequence, created_at, action, payload_json, previous_hash, entry_hash
         FROM audit_log ORDER BY sequence`
      )
      .all() as AuditRow[]
    let previousHash = GENESIS_HASH

    for (const [index, entry] of entries.entries()) {
      const { entry_hash: storedHash, ...hashInput } = entry
      if (
        entry.sequence !== index + 1 ||
        entry.previous_hash !== previousHash ||
        hashEntry(hashInput) !== storedHash
      ) {
        return AuditVerificationSchema.parse({
          valid: false,
          entries: entries.length,
          firstInvalidSequence: entry.sequence
        })
      }

      previousHash = storedHash
    }

    return AuditVerificationSchema.parse({
      valid: true,
      entries: entries.length,
      firstInvalidSequence: null
    })
  }

  appendAuditEntry(action: string, payload: AuditPayload): void {
    appendAuditEntry(this.database, action, payload)
  }

  listAuditEntries(limit = 100): StoredAuditEntry[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new Error('Audit history limit must be between 1 and 500.')
    }

    const rows = this.database
      .prepare(
        `SELECT sequence, created_at, action, payload_json
         FROM audit_log ORDER BY sequence DESC LIMIT ?`
      )
      .all(limit) as Array<{
      sequence: number
      created_at: string
      action: string
      payload_json: string
    }>

    return rows.map((row) => ({
      id: String(row.sequence),
      createdAt: row.created_at,
      action: row.action,
      payload: AuditPayloadSchema.parse(JSON.parse(row.payload_json))
    }))
  }

  recordCodeAgentTask(task: CodeAgentTask, redactedOutput?: string): void {
    const validated = CodeAgentTaskSchema.parse(task)
    if (!validated.saveRedactedOutput && redactedOutput !== undefined) {
      throw new Error('Output persistence requires explicit user opt-in.')
    }
    let safeOutput: string | null = null
    if (redactedOutput !== undefined) {
      const safe = redactCodeAgentSecrets(sanitizeCodeAgentText(redactedOutput))
      const outputBytes = Buffer.from(safe, 'utf8')
      safeOutput =
        outputBytes.byteLength <= 512 * 1024
          ? safe
          : `[earlier output omitted]\n${outputBytes.subarray(-512 * 1024).toString('utf8')}`
    }
    const previous = this.database
      .prepare('SELECT redacted_output FROM code_agent_task_history WHERE id = ?')
      .get(validated.id) as { redacted_output: string | null } | undefined
    const mustPurgeDeletedOutput =
      !validated.saveRedactedOutput && previous?.redacted_output !== null && previous !== undefined

    this.database
      .prepare(
        `INSERT INTO code_agent_task_history
          (id, adapter_id, cli_name, workspace_name, workspace_path, executable_path, status,
           started_at, ended_at, exit_code, timeout_ms, max_output_bytes, max_memory_bytes,
           isolation_verified, output_truncated, save_redacted_output, redacted_output)
         VALUES
          (@id, @adapterId, @cliName, @workspaceName, @workspacePath, @executablePath, @status,
           @startedAt, @endedAt, @exitCode, @timeoutMs, @maxOutputBytes, @maxMemoryBytes,
           @isolationVerified, @outputTruncated, @saveRedactedOutput, @redactedOutput)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           ended_at = excluded.ended_at,
           exit_code = excluded.exit_code,
           isolation_verified = excluded.isolation_verified,
           output_truncated = excluded.output_truncated,
           save_redacted_output = excluded.save_redacted_output,
           redacted_output = CASE
             WHEN excluded.save_redacted_output = 0 THEN NULL
             ELSE COALESCE(excluded.redacted_output, code_agent_task_history.redacted_output)
           END`
      )
      .run({
        id: validated.id,
        adapterId: validated.adapterId,
        cliName: validated.cliName,
        workspaceName: validated.workspaceName,
        workspacePath: validated.workspacePath,
        executablePath: validated.executablePath,
        status: validated.status,
        startedAt: validated.startedAt,
        endedAt: validated.endedAt,
        exitCode: validated.exitCode,
        timeoutMs: validated.timeoutMs,
        maxOutputBytes: validated.maxOutputBytes,
        maxMemoryBytes: validated.maxMemoryBytes,
        isolationVerified: Number(validated.isolationVerified),
        outputTruncated: Number(validated.outputTruncated),
        saveRedactedOutput: Number(validated.saveRedactedOutput),
        redactedOutput: safeOutput
      })

    if (mustPurgeDeletedOutput) this.securelyPurgeDeletedRows()
  }

  deleteCodeAgentSavedOutput(taskId: string): void {
    const { taskId: validatedTaskId } = CodeAgentTaskIdSchema.parse({ taskId })
    const result = this.database
      .prepare(
        `UPDATE code_agent_task_history
         SET redacted_output = NULL, save_redacted_output = 0
         WHERE id = ?`
      )
      .run(validatedTaskId)
    if (result.changes === 0) throw new Error('The Code Agent task was not found.')
    this.securelyPurgeDeletedRows()
  }

  clearCodeAgentTaskHistory(): void {
    const existing = this.database.prepare('SELECT 1 FROM code_agent_task_history LIMIT 1').get()
    if (!existing) return
    this.database.exec('DELETE FROM code_agent_task_history')
    this.securelyPurgeDeletedRows()
  }

  listCodeAgentTasks(limit = 50): CodeAgentTask[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('Code Agent history limit must be between 1 and 100.')
    }
    const rows = this.database
      .prepare(
        `SELECT id, adapter_id, cli_name, workspace_name, workspace_path, executable_path, status,
                started_at, ended_at, exit_code, timeout_ms, max_output_bytes, max_memory_bytes,
                isolation_verified, output_truncated, save_redacted_output
         FROM code_agent_task_history ORDER BY started_at DESC LIMIT ?`
      )
      .all(limit) as CodeAgentTaskRow[]

    return rows.map((row) =>
      CodeAgentTaskSchema.parse({
        id: row.id,
        adapterId: row.adapter_id,
        cliName: row.cli_name,
        workspaceName: row.workspace_name,
        workspacePath: row.workspace_path,
        executablePath: row.executable_path,
        status: row.status,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        exitCode: row.exit_code,
        timeoutMs: row.timeout_ms,
        maxOutputBytes: row.max_output_bytes,
        maxMemoryBytes: row.max_memory_bytes,
        isolationVerified: row.isolation_verified === 1,
        outputTruncated: row.output_truncated === 1,
        saveRedactedOutput: row.save_redacted_output === 1
      })
    )
  }

  createConversation(id: string, title = 'New conversation'): ConversationSummary {
    const conversationId = z.string().uuid().parse(id)
    const safeTitle = this.normalizeConversationTitle(title)
    const now = new Date().toISOString()
    this.database
      .prepare(
        `INSERT INTO conversations (id, title, created_at, updated_at, archived_at)
         VALUES (?, ?, ?, ?, NULL)`
      )
      .run(conversationId, safeTitle, now, now)
    appendAuditEntry(this.database, 'conversation.created', { conversationId })
    const summary = this.getConversation(conversationId)
    if (!summary) throw new Error('The created conversation could not be loaded.')
    return summary
  }

  renameConversation(conversationId: string, title: string): ConversationSummary {
    const id = z.string().uuid().parse(conversationId)
    const safeTitle = this.normalizeConversationTitle(title)
    const result = this.database
      .prepare(
        `UPDATE conversations SET title = ?, updated_at = ?
         WHERE id = ? AND archived_at IS NULL`
      )
      .run(safeTitle, new Date().toISOString(), id)
    if (result.changes === 0) throw new Error('The active conversation was not found.')
    appendAuditEntry(this.database, 'conversation.renamed', { conversationId: id })
    const summary = this.getConversation(id)
    if (!summary) throw new Error('The renamed conversation could not be loaded.')
    return summary
  }

  getConversation(conversationId: string): ConversationSummary | undefined {
    const id = z.string().uuid().parse(conversationId)
    const row = this.database
      .prepare(
        `SELECT c.id, c.title, c.created_at, c.updated_at, c.archived_at,
                CASE WHEN cp.conversation_id IS NULL THEN 0 ELSE 1 END AS pinned,
                count(m.id) AS message_count,
                (SELECT preview_message.content
                 FROM messages preview_message
                 WHERE preview_message.conversation_id = c.id
                   AND preview_message.role IN ('user', 'assistant')
                   AND preview_message.content <> ''
                 ORDER BY preview_message.created_at DESC, preview_message.id DESC
                 LIMIT 1) AS preview
         FROM conversations c
         LEFT JOIN conversation_pins cp ON cp.conversation_id = c.id
         LEFT JOIN messages m ON m.conversation_id = c.id
         WHERE c.id = ?
         GROUP BY c.id`
      )
      .get(id) as ConversationRow | undefined
    return row ? this.toConversationSummary(row) : undefined
  }

  listConversations(includeArchived = false): ConversationSummary[] {
    const rows = this.database
      .prepare(
        `SELECT c.id, c.title, c.created_at, c.updated_at, c.archived_at,
                CASE WHEN cp.conversation_id IS NULL THEN 0 ELSE 1 END AS pinned,
                count(m.id) AS message_count,
                (SELECT preview_message.content
                 FROM messages preview_message
                 WHERE preview_message.conversation_id = c.id
                   AND preview_message.role IN ('user', 'assistant')
                   AND preview_message.content <> ''
                 ORDER BY preview_message.created_at DESC, preview_message.id DESC
                 LIMIT 1) AS preview
         FROM conversations c
         LEFT JOIN conversation_pins cp ON cp.conversation_id = c.id
         LEFT JOIN messages m ON m.conversation_id = c.id
         ${includeArchived ? '' : 'WHERE c.archived_at IS NULL'}
         GROUP BY c.id
         ORDER BY CASE WHEN cp.conversation_id IS NULL THEN 1 ELSE 0 END,
                  cp.pinned_at DESC, c.updated_at DESC, c.id DESC
         LIMIT ?`
      )
      .all(CONVERSATION_LIMITS.maxConversations) as ConversationRow[]
    return rows.map((row) => this.toConversationSummary(row))
  }

  searchConversations(query: string): ConversationSummary[] {
    const term = z.string().trim().min(1).max(CONVERSATION_LIMITS.searchChars).parse(query)
    const rows = this.database
      .prepare(
        `SELECT c.id, c.title, c.created_at, c.updated_at, c.archived_at,
                CASE WHEN cp.conversation_id IS NULL THEN 0 ELSE 1 END AS pinned,
                count(m.id) AS message_count,
                (SELECT preview_message.content
                 FROM messages preview_message
                 WHERE preview_message.conversation_id = c.id
                   AND preview_message.role IN ('user', 'assistant')
                   AND preview_message.content <> ''
                 ORDER BY preview_message.created_at DESC, preview_message.id DESC
                 LIMIT 1) AS preview
         FROM conversations c
         LEFT JOIN conversation_pins cp ON cp.conversation_id = c.id
         LEFT JOIN messages m ON m.conversation_id = c.id
         WHERE c.archived_at IS NULL
           AND (
             instr(lower(c.title), lower(?)) > 0
             OR EXISTS (
               SELECT 1 FROM messages search_messages
               WHERE search_messages.conversation_id = c.id
                 AND search_messages.role = 'user'
                 AND instr(lower(search_messages.content), lower(?)) > 0
             )
           )
         GROUP BY c.id
         ORDER BY CASE WHEN cp.conversation_id IS NULL THEN 1 ELSE 0 END,
                  cp.pinned_at DESC, c.updated_at DESC, c.id DESC
         LIMIT ?`
      )
      .all(term, term, CONVERSATION_LIMITS.maxConversations) as ConversationRow[]
    return rows.map((row) => this.toConversationSummary(row))
  }

  listConversationBranches(conversationId: string): ConversationBranch[] {
    const id = z.string().uuid().parse(conversationId)
    if (!this.getConversation(id)) throw new Error('The conversation was not found.')
    const requestedBranch = this.database
      .prepare('SELECT root_conversation_id FROM conversation_branches WHERE conversation_id = ?')
      .get(id) as { root_conversation_id: string } | undefined
    const rootConversationId = requestedBranch?.root_conversation_id ?? id
    const branchRows = this.database
      .prepare(
        `SELECT conversation_id, root_conversation_id, parent_conversation_id,
                anchor_message_id, kind, depth, created_at
         FROM conversation_branches
         WHERE root_conversation_id = ?
         ORDER BY created_at, conversation_id`
      )
      .all(rootConversationId) as ConversationBranchRow[]
    const rootConversation = this.getConversation(rootConversationId)
    if (!rootConversation) throw new Error('The root conversation was not found.')
    return [
      ConversationBranchSchema.parse({
        conversation: rootConversation,
        rootConversationId,
        parentConversationId: null,
        anchorMessageId: null,
        kind: null,
        depth: 0
      }),
      ...branchRows.map((branch) => {
        const conversation = this.getConversation(branch.conversation_id)
        if (!conversation) throw new Error('A conversation branch could not be loaded.')
        return ConversationBranchSchema.parse({
          conversation,
          rootConversationId: branch.root_conversation_id,
          parentConversationId: branch.parent_conversation_id,
          anchorMessageId: branch.anchor_message_id,
          kind: branch.kind,
          depth: branch.depth
        })
      })
    ]
  }

  createConversationBranch(input: {
    parentConversationId: string
    sourceMessageId: string
    kind: ConversationBranchKind
  }): CreatedConversationBranch {
    const parentConversationId = z.string().uuid().parse(input.parentConversationId)
    const sourceMessageId = z.string().uuid().parse(input.sourceMessageId)
    const kind = ConversationBranchKindSchema.parse(input.kind)
    const branchId = randomUUID()
    let untrustedSources: UntrustedContentSource[] = []
    let userMessage = ''

    this.database.transaction(() => {
      const parent = this.getConversation(parentConversationId)
      if (!parent || parent.archivedAt !== null) {
        throw new Error('The active conversation was not found.')
      }
      const source = this.database
        .prepare(
          `SELECT id, conversation_id, role, content, created_at
           FROM messages WHERE id = ? AND conversation_id = ?`
        )
        .get(sourceMessageId, parentConversationId) as
        | Pick<ConversationMessageRow, 'id' | 'conversation_id' | 'role' | 'content' | 'created_at'>
        | undefined
      if (
        !source ||
        (kind === 'edit' && source.role !== 'user') ||
        (kind === 'regenerate' && source.role !== 'assistant')
      ) {
        throw new Error('The selected source message cannot be branched with this action.')
      }

      const sourceUserMessage =
        kind === 'edit'
          ? source
          : (this.database
              .prepare(
                `SELECT id, conversation_id, role, content, created_at
                 FROM messages
                 WHERE conversation_id = ? AND role = 'user'
                   AND (created_at < ? OR (created_at = ? AND id < ?))
                 ORDER BY created_at DESC, id DESC
                 LIMIT 1`
              )
              .get(parentConversationId, source.created_at, source.created_at, source.id) as
              typeof source | undefined)
      if (!sourceUserMessage) {
        throw new Error('The selected assistant response has no user message to regenerate.')
      }

      const provenance = this.getConversationMessageProvenance(sourceUserMessage.id)
      userMessage = sourceUserMessage.content
      untrustedSources = provenance.known
        ? provenance.sourceTypes
        : UntrustedContentSourceSchema.options

      const parentBranch = this.database
        .prepare(
          `SELECT root_conversation_id, depth FROM conversation_branches
           WHERE conversation_id = ?`
        )
        .get(parentConversationId) as { root_conversation_id: string; depth: number } | undefined
      const rootConversationId = parentBranch?.root_conversation_id ?? parentConversationId
      const depth = (parentBranch?.depth ?? 0) + 1
      if (depth > CONVERSATION_LIMITS.maxBranchDepth) {
        throw new Error('The maximum conversation branch depth has been reached.')
      }
      const branchCount = this.database
        .prepare(
          'SELECT count(*) AS count FROM conversation_branches WHERE root_conversation_id = ?'
        )
        .get(rootConversationId) as { count: number }
      if (branchCount.count >= CONVERSATION_LIMITS.maxBranchesPerConversation) {
        throw new Error('The maximum number of branches for this conversation has been reached.')
      }

      const sourceTurnUser = this.database
        .prepare(
          `SELECT id, created_at FROM messages
           WHERE conversation_id = ? AND id = ? AND role = 'user'`
        )
        .get(parentConversationId, sourceUserMessage.id) as
        { id: string; created_at: string } | undefined
      if (!sourceTurnUser) throw new Error('The source message could not be loaded.')

      const priorMessages = this.database
        .prepare(
          `SELECT id, conversation_id, role, content, source, completion_state, created_at
           FROM messages
           WHERE conversation_id = ? AND role IN ('user', 'assistant')
             AND completion_state != 'streaming'
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT ?`
        )
        .all(
          parentConversationId,
          sourceTurnUser.created_at,
          sourceTurnUser.created_at,
          sourceTurnUser.id,
          CONVERSATION_LIMITS.maxContextMessages
        ) as ConversationMessageRow[]

      const copiedMessages = priorMessages.reverse()
      const copyTurn = new Map<string, boolean>()
      for (const message of copiedMessages) {
        if (message.role === 'user') {
          const previousProvenance = this.getConversationMessageProvenance(message.id)
          copyTurn.set(
            message.id,
            previousProvenance.known && previousProvenance.sourceTypes.length === 0
          )
        }
      }

      const now = new Date().toISOString()
      this.database
        .prepare(
          `INSERT INTO conversations (id, title, created_at, updated_at, archived_at)
           VALUES (?, ?, ?, ?, NULL)`
        )
        .run(branchId, this.normalizeConversationTitle(parent.title), now, now)
      this.database
        .prepare(
          `INSERT INTO conversation_branches
            (conversation_id, root_conversation_id, parent_conversation_id,
             anchor_message_id, kind, depth, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(branchId, rootConversationId, parentConversationId, sourceMessageId, kind, depth, now)

      let copyCurrentTurn = false
      for (const message of copiedMessages) {
        if (message.role === 'user') copyCurrentTurn = copyTurn.get(message.id) ?? false
        if (!copyCurrentTurn) continue
        const copiedMessageId = randomUUID()
        this.database
          .prepare(
            `INSERT INTO messages
              (id, conversation_id, role, content, created_at, source, completion_state)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            copiedMessageId,
            branchId,
            message.role,
            message.content,
            message.created_at,
            message.source,
            message.completion_state
          )
        if (message.role === 'user') {
          this.database
            .prepare(
              `INSERT INTO conversation_message_provenance (message_id, known, source_types_json)
               VALUES (?, 1, '[]')`
            )
            .run(copiedMessageId)
        }
      }
      appendAuditEntry(this.database, 'conversation.branch_created', {
        conversationId: branchId,
        parentConversationId,
        sourceMessageId,
        kind,
        depth
      })
    })()

    const conversation = this.getConversation(branchId)
    if (!conversation) throw new Error('The conversation branch could not be loaded.')
    return { conversation, untrustedSources, userMessage }
  }

  getConversationMessageProvenance(messageId: string): ConversationMessageProvenance {
    const id = z.string().uuid().parse(messageId)
    const row = this.database
      .prepare(
        `SELECT known, source_types_json
         FROM conversation_message_provenance WHERE message_id = ?`
      )
      .get(id) as { known: number; source_types_json: string } | undefined
    if (!row) return { known: false, sourceTypes: [] }
    return {
      known: row.known === 1,
      sourceTypes: z
        .array(UntrustedContentSourceSchema)
        .max(8)
        .parse(JSON.parse(row.source_types_json))
    }
  }

  listConversationMessages(
    conversationId: string,
    beforeMessageId?: string,
    limit: number = CONVERSATION_LIMITS.defaultPageSize
  ): ConversationMessage[] {
    const id = z.string().uuid().parse(conversationId)
    if (!Number.isInteger(limit) || limit < 1 || limit > CONVERSATION_LIMITS.maxPageSize) {
      throw new Error(
        `Conversation message page size must be between 1 and ${CONVERSATION_LIMITS.maxPageSize}.`
      )
    }
    if (!this.getConversation(id)) throw new Error('The conversation was not found.')

    let rows: ConversationMessageRow[]
    if (beforeMessageId) {
      const cursorId = z.string().uuid().parse(beforeMessageId)
      const cursor = this.database
        .prepare(
          `SELECT created_at, id FROM messages
           WHERE id = ? AND conversation_id = ? AND role IN ('user', 'assistant')`
        )
        .get(cursorId, id) as { created_at: string; id: string } | undefined
      if (!cursor) throw new Error('The conversation message cursor was not found.')
      rows = this.database
        .prepare(
          `SELECT id, conversation_id, role, content, source, completion_state, created_at
           FROM messages
           WHERE conversation_id = ? AND role IN ('user', 'assistant')
             AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT ?`
        )
        .all(id, cursor.created_at, cursor.created_at, cursor.id, limit) as ConversationMessageRow[]
    } else {
      rows = this.database
        .prepare(
          `SELECT id, conversation_id, role, content, source, completion_state, created_at
           FROM messages
           WHERE conversation_id = ? AND role IN ('user', 'assistant')
           ORDER BY created_at DESC, id DESC
           LIMIT ?`
        )
        .all(id, limit) as ConversationMessageRow[]
    }

    return rows.reverse().map((row) => this.toConversationMessage(row))
  }

  getConversationContext(conversationId: string): ConversationMessage[] {
    const id = z.string().uuid().parse(conversationId)
    const conversation = this.getConversation(id)
    if (!conversation || conversation.archivedAt !== null) {
      throw new Error('The conversation is missing or archived.')
    }
    const rows = this.database
      .prepare(
        `SELECT id, conversation_id, role, content, source, completion_state, created_at
         FROM messages
         WHERE conversation_id = ? AND role IN ('user', 'assistant')
           AND completion_state != 'streaming'
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(id, CONVERSATION_LIMITS.maxContextMessages) as ConversationMessageRow[]
    return rows.reverse().map((row) => this.toConversationMessage(row))
  }

  appendConversationUserMessage(input: {
    id: string
    conversationId: string
    content: string
    source: ConversationSource
    untrustedSources?: UntrustedContentSource[]
  }): ConversationMessage | null {
    const id = z.string().uuid().parse(input.id)
    const conversationId = z.string().uuid().parse(input.conversationId)
    const content = z
      .string()
      .trim()
      .min(1)
      .max(CONVERSATION_LIMITS.messageChars)
      .parse(input.content)
    const source = ConversationSourceSchema.parse(input.source)
    const untrustedSources = z
      .array(UntrustedContentSourceSchema)
      .max(8)
      .parse(input.untrustedSources ?? [])
    if (source === 'voice' && !this.getSettings().rememberVoiceChatInMemory) return null

    const now = this.nextConversationMessageTimestamp(conversationId)
    this.database.transaction(() => {
      const conversation = this.getConversation(conversationId)
      if (!conversation || conversation.archivedAt !== null) {
        throw new Error('The conversation is missing or archived.')
      }
      const previousUserMessages = this.database
        .prepare(
          `SELECT count(*) AS count FROM messages
           WHERE conversation_id = ? AND role = 'user'`
        )
        .get(conversationId) as { count: number }
      this.database
        .prepare(
          `INSERT INTO messages
            (id, conversation_id, role, content, created_at, source, completion_state)
           VALUES (?, ?, 'user', ?, ?, ?, 'complete')`
        )
        .run(id, conversationId, content, now, source)
      this.database
        .prepare(
          `INSERT INTO conversation_message_provenance (message_id, known, source_types_json)
           VALUES (?, 1, ?)`
        )
        .run(id, JSON.stringify(untrustedSources))
      const title =
        previousUserMessages.count === 0
          ? this.normalizeConversationTitle(content)
          : conversation.title
      this.database
        .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
        .run(title, now, conversationId)
      appendAuditEntry(this.database, 'conversation.message_saved', {
        conversationId,
        messageId: id,
        role: 'user',
        source,
        characters: [...content].length
      })
    })()
    return this.getConversationMessage(id) ?? null
  }

  startConversationAssistantMessage(input: {
    id: string
    conversationId: string
    source: ConversationSource
  }): ConversationMessage | null {
    const id = z.string().uuid().parse(input.id)
    const conversationId = z.string().uuid().parse(input.conversationId)
    const source = ConversationSourceSchema.parse(input.source)
    if (source === 'voice' && !this.getSettings().rememberVoiceChatInMemory) return null
    const now = this.nextConversationMessageTimestamp(conversationId)
    const conversation = this.getConversation(conversationId)
    if (!conversation || conversation.archivedAt !== null) {
      throw new Error('The conversation is missing or archived.')
    }
    this.database
      .prepare(
        `INSERT INTO messages
          (id, conversation_id, role, content, created_at, source, completion_state)
         VALUES (?, ?, 'assistant', '', ?, ?, 'streaming')`
      )
      .run(id, conversationId, now, source)
    this.database
      .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
      .run(now, conversationId)
    appendAuditEntry(this.database, 'conversation.response_started', {
      conversationId,
      messageId: id,
      source
    })
    return this.getConversationMessage(id) ?? null
  }

  appendConversationAssistantText(messageId: string, conversationId: string, text: string): void {
    const id = z.string().uuid().parse(messageId)
    const parentId = z.string().uuid().parse(conversationId)
    const delta = z.string().max(CONVERSATION_LIMITS.messageChars).parse(text)
    const row = this.database
      .prepare(
        `SELECT content, completion_state FROM messages
         WHERE id = ? AND conversation_id = ? AND role = 'assistant'`
      )
      .get(id, parentId) as { content: string; completion_state: string } | undefined
    if (!row || row.completion_state !== 'streaming') {
      throw new Error('The assistant message is not streaming.')
    }
    if (row.content.length + delta.length > CONVERSATION_LIMITS.messageChars) {
      throw new Error('The assistant response exceeded the saved message limit.')
    }
    this.database
      .prepare(
        `UPDATE messages SET content = content || ?
         WHERE id = ? AND conversation_id = ? AND completion_state = 'streaming'`
      )
      .run(delta, id, parentId)
  }

  resetConversationAssistantText(messageId: string, conversationId: string): void {
    const id = z.string().uuid().parse(messageId)
    const parentId = z.string().uuid().parse(conversationId)
    const result = this.database
      .prepare(
        `UPDATE messages SET content = ''
         WHERE id = ? AND conversation_id = ? AND role = 'assistant'
           AND completion_state = 'streaming'`
      )
      .run(id, parentId)
    if (result.changes === 0) throw new Error('The assistant message is not streaming.')
  }

  finishConversationAssistantMessage(
    messageId: string,
    conversationId: string,
    completion: Exclude<ConversationCompletion, 'streaming'>
  ): void {
    const id = z.string().uuid().parse(messageId)
    const parentId = z.string().uuid().parse(conversationId)
    const state = ConversationCompletionSchema.exclude(['streaming']).parse(completion)
    const row = this.database
      .prepare(
        `SELECT length(content) AS characters FROM messages
         WHERE id = ? AND conversation_id = ? AND role = 'assistant'
           AND completion_state = 'streaming'`
      )
      .get(id, parentId) as { characters: number } | undefined
    if (!row) throw new Error('The assistant message is not streaming.')
    this.database
      .prepare(
        `UPDATE messages SET completion_state = ?
         WHERE id = ? AND conversation_id = ? AND completion_state = 'streaming'`
      )
      .run(state, id, parentId)
    this.database
      .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), parentId)
    appendAuditEntry(this.database, 'conversation.response_finished', {
      conversationId: parentId,
      messageId: id,
      completion: state,
      characters: row.characters
    })
  }

  archiveConversation(conversationId: string): void {
    const id = z.string().uuid().parse(conversationId)
    const now = new Date().toISOString()
    const result = this.database
      .prepare(
        `UPDATE conversations SET archived_at = ?, updated_at = ?
         WHERE id = ? AND archived_at IS NULL`
      )
      .run(now, now, id)
    if (result.changes === 0) throw new Error('The active conversation was not found.')
    appendAuditEntry(this.database, 'conversation.archived', { conversationId: id })
  }

  restoreConversation(conversationId: string): void {
    const id = z.string().uuid().parse(conversationId)
    const result = this.database
      .prepare(
        `UPDATE conversations SET archived_at = NULL, updated_at = ?
         WHERE id = ? AND archived_at IS NOT NULL`
      )
      .run(new Date().toISOString(), id)
    if (result.changes === 0) throw new Error('The archived conversation was not found.')
    appendAuditEntry(this.database, 'conversation.restored', { conversationId: id })
  }

  setConversationPinned(conversationId: string, pinned: boolean): ConversationSummary {
    const id = z.string().uuid().parse(conversationId)
    const shouldPin = z.boolean().parse(pinned)
    this.database.transaction(() => {
      const exists = this.database.prepare('SELECT 1 FROM conversations WHERE id = ?').get(id)
      if (!exists) throw new Error('The conversation was not found.')

      const currentPin = this.database
        .prepare('SELECT 1 FROM conversation_pins WHERE conversation_id = ?')
        .get(id)
      if (Boolean(currentPin) === shouldPin) return

      if (shouldPin) {
        this.database
          .prepare('INSERT INTO conversation_pins (conversation_id, pinned_at) VALUES (?, ?)')
          .run(id, new Date().toISOString())
      } else {
        this.database.prepare('DELETE FROM conversation_pins WHERE conversation_id = ?').run(id)
      }
      appendAuditEntry(this.database, shouldPin ? 'conversation.pinned' : 'conversation.unpinned', {
        conversationId: id
      })
    })()

    const conversation = this.getConversation(id)
    if (!conversation) throw new Error('The updated conversation could not be loaded.')
    return conversation
  }

  deleteConversation(conversationId: string): void {
    const id = z.string().uuid().parse(conversationId)
    const result = this.database.prepare('DELETE FROM conversations WHERE id = ?').run(id)
    if (result.changes === 0) throw new Error('The conversation was not found.')
    appendAuditEntry(this.database, 'conversation.deleted', { conversationId: id })
    this.securelyPurgeDeletedRows()
  }

  deleteConversationMessage(conversationId: string, messageId: string): void {
    const id = z.string().uuid().parse(conversationId)
    const message = z.string().uuid().parse(messageId)
    const result = this.database
      .prepare(
        `DELETE FROM messages WHERE id = ? AND conversation_id = ? AND role IN ('user', 'assistant')`
      )
      .run(message, id)
    if (result.changes === 0) throw new Error('The conversation message was not found.')
    appendAuditEntry(this.database, 'conversation.message_deleted', {
      conversationId: id,
      messageId: message
    })
    this.securelyPurgeDeletedRows()
  }

  clearConversations(conversationIds: string[]): number {
    const ids = z
      .array(z.string().uuid())
      .max(CONVERSATION_LIMITS.maxConversations)
      .parse(conversationIds)
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return 0
    const placeholders = uniqueIds.map(() => '?').join(', ')
    const result = this.database
      .prepare(`DELETE FROM conversations WHERE id IN (${placeholders})`)
      .run(...uniqueIds)
    if (result.changes > 0) {
      appendAuditEntry(this.database, 'conversation.history_cleared', {
        conversations: result.changes
      })
      this.securelyPurgeDeletedRows()
    }
    return result.changes
  }

  createGatewayKey(input: {
    id: string
    provider: StoredGatewayKey['provider']
    origin: string | null
    label: string
    encryptedSecret: Buffer
    maskedKey: string
    createdAt: string
  }): void {
    this.database
      .prepare(
        `INSERT INTO gateway_keys
          (id, provider, origin, label, encrypted_secret, masked_key, status, health,
           monthly_budget_nano_usd, created_at, updated_at)
         VALUES (@id, @provider, @origin, @label, @encryptedSecret, @maskedKey, 'disabled',
           'unknown', 0, @createdAt, @createdAt)`
      )
      .run(input)
  }

  getOpenAICompatibleConfig(): OpenAICompatibleProviderConfig | undefined {
    const row = this.database
      .prepare(
        `SELECT endpoint_url, origin, model_id, private_address_confirmation, free_not_billed,
                input_price_nano_usd_per_million, output_price_nano_usd_per_million
         FROM gateway_provider_config WHERE provider = 'openai-compatible'`
      )
      .get() as
      | {
          endpoint_url: string
          origin: string
          model_id: string
          private_address_confirmation: string | null
          free_not_billed: number
          input_price_nano_usd_per_million: number | null
          output_price_nano_usd_per_million: number | null
        }
      | undefined
    if (!row) return undefined
    return OpenAICompatibleProviderConfigSchema.parse({
      endpointUrl: row.endpoint_url,
      origin: row.origin,
      modelId: row.model_id,
      privateAddressConfirmation: row.private_address_confirmation,
      freeNotBilled: row.free_not_billed === 1,
      inputPriceNanoUsdPerMillion: row.input_price_nano_usd_per_million,
      outputPriceNanoUsdPerMillion: row.output_price_nano_usd_per_million
    })
  }

  getGatewayProviderConsent(
    provider: StoredGatewayProviderConsent['provider'],
    origin: string,
    modelId: string
  ): StoredGatewayProviderConsent | undefined {
    const row = this.database
      .prepare(
        `SELECT provider, origin, model_id, granted_at, expires_at, last_observed_at, revoked_at
         FROM gateway_provider_consents
         WHERE provider = ? AND origin = ? AND model_id = ?`
      )
      .get(provider, origin, modelId) as
      | {
          provider: StoredGatewayProviderConsent['provider']
          origin: string
          model_id: string
          granted_at: string
          expires_at: string
          last_observed_at: string
          revoked_at: string | null
        }
      | undefined
    return row
      ? {
          provider: row.provider,
          origin: row.origin,
          modelId: row.model_id,
          grantedAt: row.granted_at,
          expiresAt: row.expires_at,
          lastObservedAt: row.last_observed_at,
          revokedAt: row.revoked_at
        }
      : undefined
  }

  grantGatewayProviderConsent(
    input: Omit<StoredGatewayProviderConsent, 'lastObservedAt' | 'revokedAt'>
  ): void {
    this.database
      .prepare(
        `INSERT INTO gateway_provider_consents
          (provider, origin, model_id, granted_at, expires_at, last_observed_at, revoked_at)
         VALUES (@provider, @origin, @modelId, @grantedAt, @expiresAt, @grantedAt, NULL)
         ON CONFLICT(provider, origin, model_id) DO UPDATE SET
           granted_at = excluded.granted_at,
           expires_at = excluded.expires_at,
           last_observed_at = excluded.last_observed_at,
           revoked_at = NULL`
      )
      .run(input)
  }

  observeGatewayProviderConsentClock(
    provider: StoredGatewayProviderConsent['provider'],
    origin: string,
    modelId: string,
    observedAt: string
  ): void {
    this.database
      .prepare(
        `UPDATE gateway_provider_consents SET last_observed_at = ?
         WHERE provider = ? AND origin = ? AND model_id = ? AND revoked_at IS NULL`
      )
      .run(observedAt, provider, origin, modelId)
  }

  revokeGatewayProviderConsent(
    provider: StoredGatewayProviderConsent['provider'],
    origin: string,
    modelId: string,
    revokedAt: string
  ): void {
    this.database
      .prepare(
        `UPDATE gateway_provider_consents SET revoked_at = ?
         WHERE provider = ? AND origin = ? AND model_id = ?`
      )
      .run(revokedAt, provider, origin, modelId)
  }

  setOpenAICompatibleConfig(rawConfig: OpenAICompatibleProviderConfig, updatedAt: string): void {
    const config = OpenAICompatibleProviderConfigSchema.parse(rawConfig)
    const existing = this.getOpenAICompatibleConfig()
    const originChanged = existing !== undefined && existing.origin !== config.origin
    this.database.transaction(() => {
      if (originChanged) {
        this.database
          .prepare(
            `UPDATE gateway_keys
             SET encrypted_secret = NULL, status = 'revoked', health = 'unknown',
                 updated_at = ?, revoked_at = ?
             WHERE provider = 'openai-compatible' AND status != 'revoked'`
          )
          .run(updatedAt, updatedAt)
      }
      this.database
        .prepare(
          `INSERT INTO gateway_provider_config
            (provider, endpoint_url, origin, model_id, private_address_confirmation,
             free_not_billed, input_price_nano_usd_per_million,
             output_price_nano_usd_per_million, updated_at)
           VALUES ('openai-compatible', @endpointUrl, @origin, @modelId,
                   @privateAddressConfirmation, @freeNotBilled, @inputPriceNanoUsdPerMillion,
                   @outputPriceNanoUsdPerMillion, @updatedAt)
           ON CONFLICT(provider) DO UPDATE SET
             endpoint_url = excluded.endpoint_url,
             origin = excluded.origin,
             model_id = excluded.model_id,
             private_address_confirmation = excluded.private_address_confirmation,
             free_not_billed = excluded.free_not_billed,
             input_price_nano_usd_per_million = excluded.input_price_nano_usd_per_million,
             output_price_nano_usd_per_million = excluded.output_price_nano_usd_per_million,
             updated_at = excluded.updated_at`
        )
        .run({ ...config, freeNotBilled: config.freeNotBilled ? 1 : 0, updatedAt })
      if (originChanged) {
        appendAuditEntry(this.database, 'gateway.compatible_origin_changed', {
          provider: 'openai-compatible',
          keysRevoked: true
        })
      }
    })()
  }

  clearOpenAICompatibleConfig(updatedAt: string): void {
    this.database.transaction(() => {
      this.database
        .prepare(
          `UPDATE gateway_keys
           SET encrypted_secret = NULL, status = 'revoked', health = 'unknown',
               updated_at = ?, revoked_at = ?
           WHERE provider = 'openai-compatible' AND status != 'revoked'`
        )
        .run(updatedAt, updatedAt)
      const result = this.database
        .prepare(`DELETE FROM gateway_provider_config WHERE provider = 'openai-compatible'`)
        .run()
      if (result.changes > 0) {
        appendAuditEntry(this.database, 'gateway.compatible_endpoint_removed', {
          provider: 'openai-compatible'
        })
      }
    })()
  }

  getGatewayKey(id: string): StoredGatewayKey | undefined {
    const row = this.database
      .prepare(
        `SELECT id, provider, origin, label, encrypted_secret, masked_key, status, health,
                monthly_budget_nano_usd, created_at, last_validated_at
         FROM gateway_keys WHERE id = ?`
      )
      .get(id) as GatewayKeyRow | undefined
    return row ? this.toStoredGatewayKey(row) : undefined
  }

  listGatewayKeys(): StoredGatewayKey[] {
    const rows = this.database
      .prepare(
        `SELECT id, provider, origin, label, encrypted_secret, masked_key, status, health,
                monthly_budget_nano_usd, created_at, last_validated_at
         FROM gateway_keys ORDER BY created_at DESC`
      )
      .all() as GatewayKeyRow[]
    return rows.map((row) => this.toStoredGatewayKey(row))
  }

  rotateGatewayKey(
    id: string,
    encryptedSecret: Buffer,
    maskedKey: string,
    updatedAt: string
  ): void {
    const result = this.database
      .prepare(
        `UPDATE gateway_keys
         SET encrypted_secret = ?, masked_key = ?, status = 'disabled', health = 'unknown',
             last_validated_at = NULL, updated_at = ?, revoked_at = NULL
         WHERE id = ? AND status != 'revoked'`
      )
      .run(encryptedSecret, maskedKey, updatedAt, id)
    if (result.changes === 0) throw new Error('The key does not exist or has been revoked.')
  }

  setGatewayKeyEnabled(id: string, enabled: boolean, updatedAt: string): void {
    const result = enabled
      ? this.database
          .prepare(
            `UPDATE gateway_keys SET status = 'enabled', updated_at = ?
             WHERE id = ? AND health = 'healthy' AND encrypted_secret IS NOT NULL
               AND revoked_at IS NULL
               AND (
                 monthly_budget_nano_usd > 0 OR
                 (provider = 'openai-compatible' AND EXISTS (
                   SELECT 1 FROM gateway_provider_config
                   WHERE provider = 'openai-compatible'
                     AND origin = gateway_keys.origin
                     AND free_not_billed = 1
                 ))
               )`
          )
          .run(updatedAt, id)
      : this.database
          .prepare(
            `UPDATE gateway_keys SET status = 'disabled', updated_at = ?
             WHERE id = ? AND revoked_at IS NULL`
          )
          .run(updatedAt, id)
    if (result.changes === 0) {
      const current = this.getGatewayKey(id)
      if (!current) throw new Error('The key was not found.')
      if (enabled) {
        throw new Error(
          'Validate the key and set a monthly budget, or configure free / not billed pricing, before enabling it.'
        )
      }
      if (current.status === 'revoked') throw new Error('The key has been revoked.')
      throw new Error('The key could not be disabled.')
    }
  }

  setGatewayKeyBudget(id: string, budgetNanoUsd: number, updatedAt: string): void {
    const result = this.database
      .prepare(
        `UPDATE gateway_keys
         SET monthly_budget_nano_usd = ?,
             status = CASE WHEN ? = 0 THEN 'disabled' ELSE status END,
             updated_at = ?
         WHERE id = ? AND status != 'revoked'`
      )
      .run(budgetNanoUsd, budgetNanoUsd, updatedAt, id)
    if (result.changes === 0) throw new Error('The key does not exist or has been revoked.')
  }

  setGatewayKeyHealth(
    id: string,
    health: StoredGatewayKey['health'],
    validatedAt: string | null,
    updatedAt: string
  ): void {
    const result = this.database
      .prepare(
        `UPDATE gateway_keys SET health = ?, last_validated_at = ?, updated_at = ?
         WHERE id = ? AND status != 'revoked'`
      )
      .run(health, validatedAt, updatedAt, id)
    if (result.changes === 0) throw new Error('The key does not exist or has been revoked.')
  }

  revokeGatewayKey(id: string, revokedAt: string): void {
    const result = this.database
      .prepare(
        `UPDATE gateway_keys
         SET encrypted_secret = NULL, status = 'revoked', health = 'unknown',
             updated_at = ?, revoked_at = ?
         WHERE id = ? AND status != 'revoked'`
      )
      .run(revokedAt, revokedAt, id)
    if (result.changes === 0) throw new Error('The key does not exist or has already been revoked.')
  }

  getGatewayMonthSpend(keyId: string, monthStart: string): number {
    const row = this.database
      .prepare(
        `SELECT COALESCE(SUM(cost_nano_usd), 0) AS spend
         FROM gateway_requests WHERE key_id = ? AND created_at >= ?`
      )
      .get(keyId, monthStart) as { spend: number }
    return row.spend
  }

  recordGatewayRequest(request: GatewayRequestRecord): void {
    this.database
      .prepare(
        `INSERT INTO gateway_requests
          (id, created_at, provider, model, key_id, tool, input_tokens, output_tokens, usage_source,
           cost_nano_usd, latency_ms, status, error_code, not_billed_by_provider)
         VALUES (@id, @createdAt, @provider, @model, @keyId, @tool, @inputTokens,
           @outputTokens, @usageSource, @costNanoUsd, @latencyMs, @status, @errorCode,
           @notBilledByProvider)`
      )
      .run({
        usageSource: request.usageSource ?? 'reported',
        ...request,
        notBilledByProvider: request.notBilledByProvider ? 1 : 0
      })
  }

  listGatewayRequests(limit = 50): GatewayRequestRecord[] {
    const rows = this.database
      .prepare(
        `SELECT id, created_at, provider, model, key_id, tool, input_tokens, output_tokens,
                usage_source, cost_nano_usd, latency_ms, status, error_code,
                not_billed_by_provider
         FROM gateway_requests ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit) as GatewayRequestRow[]
    return rows.map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      provider: row.provider,
      model: row.model,
      keyId: row.key_id,
      tool: row.tool,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      usageSource: row.usage_source,
      notBilledByProvider: row.not_billed_by_provider === 1,
      costNanoUsd: row.cost_nano_usd,
      latencyMs: row.latency_ms,
      status: row.status,
      errorCode: row.error_code
    }))
  }

  listGatewayDailyCosts(startDate: string): Array<{ date: string; costNanoUsd: number }> {
    const rows = this.database
      .prepare(
        `SELECT substr(created_at, 1, 10) AS date, SUM(cost_nano_usd) AS cost_nano_usd
         FROM gateway_requests WHERE created_at >= ?
         GROUP BY substr(created_at, 1, 10) ORDER BY date`
      )
      .all(startDate) as GatewayDailyCostRow[]
    return rows.map((row) => ({ date: row.date, costNanoUsd: row.cost_nano_usd }))
  }

  getGatewayCostGroups(monthStart: string): GatewayCostGroups {
    const mapRows = (rows: GatewayCostGroupRow[]): GatewayCostGroups['byProvider'] =>
      rows.map((row) => ({
        id: row.id,
        label: row.label,
        costNanoUsd: row.cost_nano_usd,
        notBilledByProvider: row.not_billed_by_provider === 1
      }))
    const byProvider = this.database
      .prepare(
        `SELECT provider || CASE WHEN not_billed_by_provider = 1 THEN ':not-billed' ELSE '' END AS id,
                provider AS label, SUM(cost_nano_usd) AS cost_nano_usd,
                not_billed_by_provider
         FROM gateway_requests WHERE created_at >= ?
         GROUP BY provider, not_billed_by_provider ORDER BY cost_nano_usd DESC`
      )
      .all(monthStart) as GatewayCostGroupRow[]
    const byTool = this.database
      .prepare(
        `SELECT tool || CASE WHEN not_billed_by_provider = 1 THEN ':not-billed' ELSE '' END AS id,
                tool AS label, SUM(cost_nano_usd) AS cost_nano_usd,
                not_billed_by_provider
         FROM gateway_requests WHERE created_at >= ?
         GROUP BY tool, not_billed_by_provider ORDER BY cost_nano_usd DESC`
      )
      .all(monthStart) as GatewayCostGroupRow[]
    const byKey = this.database
      .prepare(
        `SELECT COALESCE(gateway_requests.key_id, 'revoked-key') AS id,
                COALESCE(gateway_keys.label, 'Revoked key') AS label,
                SUM(gateway_requests.cost_nano_usd) AS cost_nano_usd,
                0 AS not_billed_by_provider
         FROM gateway_requests LEFT JOIN gateway_keys ON gateway_keys.id = gateway_requests.key_id
         WHERE gateway_requests.created_at >= ? AND gateway_requests.provider = 'gemini'
         GROUP BY gateway_requests.key_id, gateway_keys.label
         ORDER BY cost_nano_usd DESC`
      )
      .all(monthStart) as GatewayCostGroupRow[]
    return {
      byProvider: mapRows(byProvider),
      byTool: mapRows(byTool),
      byKey: mapRows(byKey)
    }
  }

  addApprovedFolder(folder: StoredApprovedFolder): void {
    this.database
      .prepare('INSERT INTO approved_folders (id, label, path, added_at) VALUES (?, ?, ?, ?)')
      .run(folder.id, folder.label, folder.path, folder.addedAt)
  }

  listApprovedFolders(): StoredApprovedFolder[] {
    const rows = this.database
      .prepare('SELECT id, label, path, added_at FROM approved_folders ORDER BY added_at')
      .all() as ApprovedFolderRow[]
    return rows.map((row) => ({
      id: row.id,
      label: row.label,
      path: row.path,
      addedAt: row.added_at
    }))
  }

  removeApprovedFolder(id: string): void {
    const result = this.database.prepare('DELETE FROM approved_folders WHERE id = ?').run(id)
    if (result.changes === 0) throw new Error('The approved folder was not found.')
  }

  createToolJob(job: StoredToolJob): void {
    this.database
      .prepare(
        `INSERT INTO tool_jobs
         (id, task_id, tool_id, action_id, params_json, status, attempt, max_attempts,
          timeout_ms, result_json, error_code, created_at, updated_at)
         VALUES (@id, @taskId, @toolId, @actionId, @paramsJson, @status, @attempt,
          @maxAttempts, @timeoutMs, @resultJson, @errorCode, @createdAt, @updatedAt)`
      )
      .run(job)
  }

  getToolJob(id: string): StoredToolJob | undefined {
    const row = this.database
      .prepare(
        `SELECT id, task_id, tool_id, action_id, params_json, status, attempt, max_attempts,
                timeout_ms, result_json, error_code, created_at, updated_at
         FROM tool_jobs WHERE id = ?`
      )
      .get(id) as ToolJobRow | undefined
    return row ? this.toStoredToolJob(row) : undefined
  }

  listToolJobs(limit = 100): StoredToolJob[] {
    const rows = this.database
      .prepare(
        `SELECT id, task_id, tool_id, action_id, params_json, status, attempt, max_attempts,
                timeout_ms, result_json, error_code, created_at, updated_at
         FROM tool_jobs ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit) as ToolJobRow[]
    return rows.map((row) => this.toStoredToolJob(row))
  }

  listPendingToolJobs(): StoredToolJob[] {
    const rows = this.database
      .prepare(
        `SELECT id, task_id, tool_id, action_id, params_json, status, attempt, max_attempts,
                timeout_ms, result_json, error_code, created_at, updated_at
         FROM tool_jobs WHERE status = 'pending' ORDER BY created_at`
      )
      .all() as ToolJobRow[]
    return rows.map((row) => this.toStoredToolJob(row))
  }

  updateToolJob(
    id: string,
    status: ToolJobStatus,
    attempt: number,
    updatedAt: string,
    resultJson: string | null = null,
    errorCode: string | null = null
  ): void {
    const result = this.database
      .prepare(
        `UPDATE tool_jobs SET status = ?, attempt = ?, updated_at = ?,
          result_json = ?, error_code = ? WHERE id = ?`
      )
      .run(status, attempt, updatedAt, resultJson, errorCode, id)
    if (result.changes === 0) throw new Error('The tool job was not found.')
  }

  recoverRunningToolJobs(updatedAt: string): void {
    this.database
      .prepare(
        `UPDATE tool_jobs SET status = 'pending', updated_at = ?, error_code = 'app_restarted'
         WHERE status = 'running'`
      )
      .run(updatedAt)
  }

  createReminder(reminder: StoredReminder): void {
    this.database
      .prepare(
        `INSERT OR IGNORE INTO reminders (id, task_id, title, remind_at, status, created_at)
         VALUES (@id, @taskId, @title, @remindAt, @status, @createdAt)`
      )
      .run(reminder)
    const stored = this.getReminder(reminder.id)
    if (
      !stored ||
      stored.taskId !== reminder.taskId ||
      stored.title !== reminder.title ||
      stored.remindAt !== reminder.remindAt
    ) {
      throw new Error('The reminder ID is already associated with a different reminder.')
    }
  }

  listReminders(limit = 100): StoredReminder[] {
    const rows = this.database
      .prepare(
        `SELECT id, task_id, title, remind_at, status, created_at FROM reminders
         ORDER BY CASE status WHEN 'scheduled' THEN 0 ELSE 1 END, remind_at LIMIT ?`
      )
      .all(limit) as ReminderRow[]
    return rows.map((row) => this.toStoredReminder(row))
  }

  getReminder(id: string): StoredReminder | undefined {
    const row = this.database
      .prepare(
        'SELECT id, task_id, title, remind_at, status, created_at FROM reminders WHERE id = ?'
      )
      .get(id) as ReminderRow | undefined
    return row ? this.toStoredReminder(row) : undefined
  }

  cancelReminder(id: string): void {
    const result = this.database
      .prepare("UPDATE reminders SET status = 'cancelled' WHERE id = ? AND status = 'scheduled'")
      .run(id)
    if (result.changes === 0) throw new Error('The reminder is not scheduled or was not found.')
  }

  listDueReminders(now: string): StoredReminder[] {
    const rows = this.database
      .prepare(
        `SELECT id, task_id, title, remind_at, status, created_at FROM reminders
         WHERE status = 'scheduled' AND remind_at <= ? ORDER BY remind_at`
      )
      .all(now) as ReminderRow[]
    return rows.map((row) => this.toStoredReminder(row))
  }

  markReminderDelivered(id: string): void {
    this.database
      .prepare("UPDATE reminders SET status = 'delivered' WHERE id = ? AND status = 'scheduled'")
      .run(id)
  }

  addBrainMemory(memory: StoredBrainMemory): void {
    const hasEmbedding =
      memory.embedding !== null &&
      memory.embeddingDimension !== null &&
      memory.embeddingModel !== null
    const noEmbedding =
      memory.embedding === null &&
      memory.embeddingDimension === null &&
      memory.embeddingModel === null
    if (!hasEmbedding && !noEmbedding) {
      throw new Error('Memory embedding metadata must be either complete or null.')
    }
    if (
      memory.embedding !== null &&
      memory.embeddingDimension !== null &&
      memory.embedding.length !== memory.embeddingDimension * Float32Array.BYTES_PER_ELEMENT
    ) {
      throw new Error('Memory embedding size does not match its dimension.')
    }
    this.database
      .prepare(
        `INSERT INTO brain_memories
          (id, kind, source, content, embedding, embedding_dimension, embedding_model, source_task_id, session_id, created_at)
         VALUES (@id, @kind, @source, @content, @embedding, @embeddingDimension, @embeddingModel, @sourceTaskId, @sessionId, @createdAt)`
      )
      .run(memory)

    if (memory.kind === 'short-term' && memory.sessionId) {
      this.database
        .prepare(
          `DELETE FROM brain_memories
           WHERE kind = 'short-term' AND session_id = ?
             AND id NOT IN (
               SELECT id FROM brain_memories
               WHERE kind = 'short-term' AND session_id = ?
               ORDER BY created_at DESC LIMIT 20
             )`
        )
        .run(memory.sessionId, memory.sessionId)
    }
  }

  listBrainMemories(limit = 200): StoredBrainMemory[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new Error('Memory history limit must be between 1 and 500.')
    }
    const rows = this.database
      .prepare(
        `SELECT id, kind, source, content, embedding, embedding_dimension, embedding_model, source_task_id, session_id, created_at
         FROM brain_memories ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit) as BrainMemoryRow[]
    return rows.map((row) => this.toStoredBrainMemory(row))
  }

  getBrainMemory(id: string): StoredBrainMemory | undefined {
    const row = this.database
      .prepare(
        `SELECT id, kind, source, content, embedding, embedding_dimension, embedding_model, source_task_id, session_id, created_at
         FROM brain_memories WHERE id = ?`
      )
      .get(id) as BrainMemoryRow | undefined
    return row ? this.toStoredBrainMemory(row) : undefined
  }

  deleteBrainMemory(id: string): void {
    const result = this.database.prepare('DELETE FROM brain_memories WHERE id = ?').run(id)
    if (result.changes === 0) throw new Error('The memory entry was not found.')
  }

  close(): void {
    if (this.database.open) this.database.close()
  }

  private nextConversationMessageTimestamp(conversationId: string): string {
    const lastMessage = this.database
      .prepare(
        `SELECT created_at FROM messages
         WHERE conversation_id = ? AND role IN ('user', 'assistant')
         ORDER BY created_at DESC, id DESC
         LIMIT 1`
      )
      .get(conversationId) as { created_at: string } | undefined
    const previousTimestamp = lastMessage ? Date.parse(lastMessage.created_at) : Number.NaN
    const timestamp = Math.max(
      Date.now(),
      Number.isFinite(previousTimestamp) ? previousTimestamp + 1 : 0
    )
    return new Date(timestamp).toISOString()
  }

  private securelyPurgeDeletedRows(): void {
    this.database.pragma('secure_delete = ON')
    this.checkpointWalForPurge()
    this.database.exec('VACUUM')
    this.checkpointWalForPurge()
  }

  private checkpointWalForPurge(): void {
    const result = this.database.pragma('wal_checkpoint(TRUNCATE)') as
      Array<{ busy: number }> | undefined
    if (!result || result.some((checkpoint) => checkpoint.busy !== 0)) {
      throw new Error('SQLite could not securely checkpoint deleted local data.')
    }
  }

  private markInterruptedConversationResponses(): void {
    const row = this.database
      .prepare(
        `SELECT count(*) AS count FROM messages
         WHERE role = 'assistant' AND completion_state = 'streaming'`
      )
      .get() as { count: number }
    if (row.count === 0) return
    this.database
      .prepare(
        `UPDATE messages SET completion_state = 'incomplete'
         WHERE role = 'assistant' AND completion_state = 'streaming'`
      )
      .run()
    appendAuditEntry(this.database, 'conversation.responses_recovered', {
      count: row.count
    })
  }

  private getConversationMessage(messageId: string): ConversationMessage | undefined {
    const id = z.string().uuid().parse(messageId)
    const row = this.database
      .prepare(
        `SELECT id, conversation_id, role, content, source, completion_state, created_at
         FROM messages
         WHERE id = ? AND role IN ('user', 'assistant')`
      )
      .get(id) as ConversationMessageRow | undefined
    return row ? this.toConversationMessage(row) : undefined
  }

  private toConversationSummary(row: ConversationRow): ConversationSummary {
    return ConversationSummarySchema.parse({
      id: row.id,
      title: row.title,
      preview: this.normalizeConversationPreview(row.preview),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at,
      pinned: row.pinned === 1,
      messageCount: row.message_count
    })
  }

  private toConversationMessage(row: ConversationMessageRow): ConversationMessage {
    return ConversationMessageSchema.parse({
      id: row.id,
      conversationId: row.conversation_id,
      role: row.role,
      content: row.content,
      source: row.source,
      completion: row.completion_state,
      createdAt: row.created_at
    })
  }

  private normalizeConversationTitle(value: string): string {
    const normalized = z.string().parse(value).normalize('NFC')
    const visible = [...normalized]
      .map((character) => {
        const codePoint = character.codePointAt(0) ?? 0
        return codePoint <= 0x1f ||
          (codePoint >= 0x7f && codePoint <= 0x9f) ||
          (codePoint >= 0x202a && codePoint <= 0x202e) ||
          (codePoint >= 0x2066 && codePoint <= 0x2069)
          ? ' '
          : character
      })
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
    let title = ''
    for (const character of visible) {
      if (title.length + character.length > CONVERSATION_LIMITS.titleChars) break
      title += character
    }
    return title || 'New conversation'
  }

  private normalizeConversationPreview(value: string | null): string {
    if (!value) return ''
    const visible = [...value.normalize('NFC')]
      .map((character) => {
        const codePoint = character.codePointAt(0) ?? 0
        return codePoint <= 0x1f ||
          (codePoint >= 0x7f && codePoint <= 0x9f) ||
          (codePoint >= 0x202a && codePoint <= 0x202e) ||
          (codePoint >= 0x2066 && codePoint <= 0x2069)
          ? ' '
          : character
      })
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
    let preview = ''
    for (const character of visible) {
      if (preview.length + character.length > CONVERSATION_LIMITS.previewChars) break
      preview += character
    }
    return preview
  }

  private toStoredToolJob(row: ToolJobRow): StoredToolJob {
    return {
      id: row.id,
      taskId: row.task_id,
      toolId: row.tool_id,
      actionId: row.action_id,
      paramsJson: row.params_json,
      status: row.status,
      attempt: row.attempt,
      maxAttempts: row.max_attempts,
      timeoutMs: row.timeout_ms,
      resultJson: row.result_json,
      errorCode: row.error_code,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  private toStoredReminder(row: ReminderRow): StoredReminder {
    return {
      id: row.id,
      taskId: row.task_id,
      title: row.title,
      remindAt: row.remind_at,
      status: row.status,
      createdAt: row.created_at
    }
  }

  private toStoredBrainMemory(row: BrainMemoryRow): StoredBrainMemory {
    return {
      id: row.id,
      kind: row.kind,
      source: row.source,
      content: row.content,
      embedding: row.embedding,
      embeddingDimension: row.embedding_dimension,
      embeddingModel: row.embedding_model,
      sourceTaskId: row.source_task_id,
      sessionId: row.session_id,
      createdAt: row.created_at
    }
  }

  private toStoredGatewayKey(row: GatewayKeyRow): StoredGatewayKey {
    return {
      id: row.id,
      provider: row.provider,
      origin: row.origin,
      label: row.label,
      encryptedSecret: row.encrypted_secret,
      maskedKey: row.masked_key,
      status: row.status,
      health: row.health,
      monthlyBudgetNanoUsd: row.monthly_budget_nano_usd,
      createdAt: row.created_at,
      lastValidatedAt: row.last_validated_at
    }
  }
}
