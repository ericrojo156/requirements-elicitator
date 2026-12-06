import { BrowserWindow, ShareMenu, app, dialog, ipcMain, safeStorage, shell } from "electron";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import crypto, { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import Anthropic from "@anthropic-ai/sdk";
import os from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { parse } from "yaml";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
// src/shared/pricing.ts
/**
* What one reply in a resumed Agent SDK session cost, from the total the session reports at the end of it. The SDK
* carries a session's cost over when it is resumed, so the reply's own cost is what it added to the total before it.
* A total below that means the count started afresh, and the whole total is the reply's.
*/
function replyCostUsd(sessionTotal, before) {
	return sessionTotal >= before ? sessionTotal - before : sessionTotal;
}
// src/shared/types.ts
var DEFAULT_JUDGMENT_SETTINGS = {
	enabled: true,
	model: "jev-latest",
	yes: .7,
	no: .3,
	kinds: {},
	downgradeModel: "claude-sonnet-5-5",
	downgradeEffort: "medium",
	downgradeProbability: .8,
	mediumModel: "",
	mediumEffort: "medium",
	mediumMaxScore: 2.5,
	stuckAfter: 2,
	tierRoles: {
		small: {
			planner: {
				model: "claude-haiku-5-5",
				effort: "medium"
			},
			coder: {
				model: "claude-haiku-5-5",
				effort: "medium"
			},
			test_creator: {
				model: "claude-haiku-5-5",
				effort: "medium"
			},
			validator: {
				model: "claude-haiku-5-5",
				effort: "medium"
			}
		},
		medium: {
			planner: {
				model: "claude-sonnet-5-5",
				effort: "medium"
			},
			coder: {
				model: "claude-haiku-5-5",
				effort: "medium"
			},
			test_creator: {
				model: "claude-haiku-5-5",
				effort: "medium"
			},
			validator: {
				model: "claude-haiku-5-5",
				effort: "medium"
			}
		},
		large: {
			planner: {
				model: "claude-opus-5-5",
				effort: "high"
			},
			coder: {
				model: "claude-sonnet-5-5",
				effort: "high"
			},
			test_creator: {
				model: "claude-sonnet-5-5",
				effort: "high"
			},
			validator: {
				model: "claude-sonnet-5-5",
				effort: "medium"
			}
		}
	},
	escalateWhenStuck: true,
	readScreenMode: "steer",
	readScreenMinLines: 300,
	readScreenChunkLines: 120
};
var DEFAULT_CURRENCY = {
	code: "USD",
	perUsd: 1,
	autoUpdate: true
};
var DEFAULT_AGENT_ACCESS = {
	enabled: false,
	port: 7863,
	repos: [],
	writeTicketRepos: [],
	createProjectsIn: null,
	addRepositoriesFrom: []
};
/** Link phrases a new Jira source treats as dependencies. */
var DEFAULT_DEPENDENCY_LINK_TYPES = ["is blocked by", "has to be done after"];
/** The columns in board order, with their display names. Null in a config turns a column off (no move to it). */
var FOLDER_COLUMNS = [
	{
		column: "backlog",
		label: "Backlog",
		folder: "backlog"
	},
	{
		column: "todo",
		label: "To Do",
		folder: "todo"
	},
	{
		column: "inProgress",
		label: "In Progress",
		folder: "in-progress"
	},
	{
		column: "review",
		label: "Review",
		folder: "review"
	},
	{
		column: "blocked",
		label: "Blocked",
		folder: "blocked"
	},
	{
		column: "done",
		label: "Done",
		folder: "done"
	}
];
var DEFAULT_FIELD_MAPPING = {
	key: "key || id || $stem",
	summary: "summary || title || $stem",
	description: "description || body || $body",
	status: "status",
	assignee: "assignee",
	sprint: "sprint",
	issueType: "type || issueType",
	priority: "priority",
	labels: "labels || tags",
	url: "url || link",
	figmaLinks: "figma || figmaLinks",
	projectKey: "project || projectKey",
	repoPath: "repo || repoPath",
	engineerPrompt: "prompt || engineerPrompt",
	dependsOn: "dependsOn || blockedBy || after"
};
/** The model vendors whose API keys can be stored in Settings. Anthropic's keys run the router and every agent. */
var MODEL_VENDORS = [
	{
		id: "anthropic",
		label: "Anthropic",
		placeholder: "sk-ant-…",
		console: "the Anthropic Console"
	},
	{
		id: "openai",
		label: "OpenAI",
		placeholder: "sk-…",
		console: "the OpenAI dashboard"
	},
	{
		id: "google",
		label: "Google Gemini",
		placeholder: "AIza…",
		console: "Google AI Studio"
	},
	{
		id: "xai",
		label: "xAI",
		placeholder: "xai-…",
		console: "the xAI console"
	},
	{
		id: "mistral",
		label: "Mistral",
		placeholder: "API key",
		console: "Mistral's console"
	},
	{
		id: "deepseek",
		label: "DeepSeek",
		placeholder: "sk-…",
		console: "the DeepSeek platform"
	},
	(
	/** TypeSafe's Jev: typed judgments (yes/no, choice, score) at the pipeline's decision points, not an agent. */
	{
		id: "typesafe",
		label: "TypeSafe (Jev)",
		placeholder: "API key",
		console: "the TypeSafe developer console"
	})
];
function emptySecretStatus() {
	return Object.fromEntries(MODEL_VENDORS.map((v) => [v.id, {
		set: false,
		usable: 0,
		keys: []
	}]));
}
/**
* Drops blank and unknown entries and empty workflows; null when nothing is left, so a ticket without choices of
* its own always stores null.
*/
function normalizeTicketWorkflowConfig(config) {
	if (!config) return null;
	const clean = (table, keep) => {
		const out = {};
		for (const [laneId, perNode] of Object.entries(table ?? {})) {
			const kept = {};
			for (const [nodeId, value] of Object.entries(perNode ?? {})) {
				const v = typeof value === "string" ? value.trim() : "";
				if (v && keep(v)) kept[nodeId] = v;
			}
			if (Object.keys(kept).length) out[laneId] = kept;
		}
		return out;
	};
	const laneId = config.laneId?.trim() || null;
	const models = clean(config.models, () => true);
	const efforts = clean(config.efforts, (v) => EFFORT_LEVELS.includes(v));
	if (!laneId && !Object.keys(models).length && !Object.keys(efforts).length) return null;
	return {
		laneId,
		models,
		efforts
	};
}
var EFFORT_LEVELS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/** The statuses of a group that has not finished: a ticket belongs to at most one such group. */
var OPEN_GROUP_STATUSES = [
	"ready",
	"running",
	"review"
];
/** Where requirements were written in a repository before they moved to the factory's own data: read once, to import them. */
var REQUIREMENTS_DIR = "docs/requirements";
/** The largest file that can be attached. */
var MAX_ATTACHMENT_BYTES = 52428800;
/** The order and names the Overview shows the categories in. */
var SPEND_CATEGORIES = [
	{
		id: "elicitation",
		label: "Requirement elicitation",
		tip: "Conversations with the Requirements Elicitator Agent, by people and outside agents"
	},
	{
		id: "ticket_creation",
		label: "Ticket creation",
		tip: "The Ticket Creator Agent's proposals from requirements, with Jev's readiness and dependency checks"
	},
	{
		id: "runs",
		label: "Runs",
		tip: "Every workflow step of every run, with Jev's judgments during the runs and the router"
	},
	{
		id: "diagnosis",
		label: "Failure diagnosis",
		tip: "Conversations with the diagnosis agent about why runs failed, and what to tell the agents on a retry"
	},
	{
		id: "log_monitoring",
		label: "Log monitoring",
		tip: "Jev's screening and triage of production log issues, and the localizer that finds the likely files"
	},
	{
		id: "log_tickets",
		label: "Tickets from logs",
		tip: "The Ticket Creator Agent's proposals from production log issues"
	},
	{
		id: "merge",
		label: "Merge all",
		tip: "The Merge Agent resolving conflicts while finished branches were merged together"
	},
	{
		id: "ticket_search",
		label: "Ticket search",
		tip: "Searching the ticket graph by meaning: Jev, or the router model without it"
	}
];
var DEFAULT_LOG_FIELDS = {
	timestamp: "timestamp || time || ts || @timestamp || t",
	level: "level || severity || lvl || log.level",
	message: "message || msg || error.message || err.message || event",
	stack: "stack || error.stack || err.stack || exception || stack_trace || stacktrace || traceback",
	service: "service || app || logger || name || component"
};
var DEFAULT_LOG_SETTINGS = {
	enabled: true,
	sources: [],
	redactPatterns: [],
	retentionDays: 14,
	samplesPerIssue: 5,
	thresholds: {
		hotfix: .72,
		bug: .35,
		impactConfidence: .5,
		blocked: .3
	},
	escalationFactor: 4,
	autoWriteHotfix: false,
	autoWriteSourceId: null,
	localize: true,
	localizerModel: ""
};
/** The extension of a requirements bundle: a project's requirements as one file. */
var REQUIREMENTS_BUNDLE_EXTENSION = "kolebra-requirements";
// src/main/db/database.ts
var SCHEMA = `
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_id TEXT,
  ticket_key TEXT,
  external_id TEXT,
  project_key TEXT,
  summary TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT,
  assignee TEXT,
  sprint TEXT,
  issue_type TEXT,
  priority TEXT,
  labels TEXT NOT NULL DEFAULT '[]',
  url TEXT,
  figma_links TEXT NOT NULL DEFAULT '[]',
  engineer_prompt TEXT NOT NULL DEFAULT '',
  repo_override TEXT,
  scheduled_at TEXT,
  factory_state TEXT NOT NULL DEFAULT 'inbox',
  active_run_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  synced_at TEXT
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  lane_id TEXT,
  lane_name TEXT,
  router_rationale TEXT,
  repo_path TEXT NOT NULL,
  default_branch TEXT NOT NULL,
  branch TEXT,
  worktree_path TEXT,
  status TEXT NOT NULL,
  current_node_id TEXT,
  branch_state TEXT NOT NULL DEFAULT 'open',
  remote TEXT,
  pushed_at TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS runs_ticket ON runs(ticket_id);

CREATE TABLE IF NOT EXISTS node_executions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  label TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  summary TEXT
);
CREATE INDEX IF NOT EXISTS node_executions_run ON node_executions(run_id);

CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  node_id TEXT,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS run_events_run ON run_events(run_id, id);

CREATE TABLE IF NOT EXISTS run_state (
  run_id TEXT PRIMARY KEY,
  state TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chains (
  id TEXT PRIMARY KEY,
  target_ticket_id TEXT NOT NULL,
  ticket_ids TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS ticket_groups (
  id TEXT PRIMARY KEY,
  repo_path TEXT NOT NULL,
  name TEXT NOT NULL,
  ticket_ids TEXT NOT NULL,
  status TEXT NOT NULL,
  auto_accept INTEGER NOT NULL DEFAULT 0,
  branch TEXT,
  worktree_path TEXT,
  base_ref TEXT,
  base_branches TEXT NOT NULL DEFAULT '[]',
  fixups TEXT NOT NULL DEFAULT '[]',
  plan TEXT,
  planner_costs TEXT NOT NULL DEFAULT '{}',
  code_review TEXT,
  code_review_costs TEXT NOT NULL DEFAULT '{}',
  follow_ups TEXT NOT NULL DEFAULT '[]',
  dismissed_findings TEXT NOT NULL DEFAULT '[]',
  plan_path TEXT,
  committed INTEGER NOT NULL DEFAULT 0,
  waiting_on TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS ticket_groups_repo ON ticket_groups(repo_path, status);

CREATE TABLE IF NOT EXISTS requirements_conversations (
  id TEXT PRIMARY KEY,
  repo_path TEXT NOT NULL,
  title TEXT NOT NULL,
  session_id TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  session_cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS requirements_conversations_repo ON requirements_conversations(repo_path);

CREATE TABLE IF NOT EXISTS requirements_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  activity TEXT NOT NULL DEFAULT '[]',
  files TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS requirements_messages_conversation ON requirements_messages(conversation_id, ts);

CREATE TABLE IF NOT EXISTS requirements_questions (
  conversation_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  text TEXT NOT NULL,
  requirement_ids TEXT NOT NULL DEFAULT '[]',
  recommendation TEXT,
  ready_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  answer TEXT,
  answered_by TEXT,
  message_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, number)
);

CREATE TABLE IF NOT EXISTS run_diagnosis_threads (
  run_id TEXT NOT NULL,
  thread TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  session_cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, thread)
);

CREATE TABLE IF NOT EXISTS run_diagnosis_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  activity TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  ts TEXT NOT NULL,
  thread TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS run_diagnosis_messages_run ON run_diagnosis_messages(run_id, ts);

CREATE TABLE IF NOT EXISTS requirement_tickets (
  repo_path TEXT NOT NULL,
  requirement_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  ticket_key TEXT NOT NULL,
  ticket_url TEXT,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'work',
  PRIMARY KEY (repo_path, requirement_id, source_id, ticket_key)
);

CREATE TABLE IF NOT EXISTS agent_ticket_proposals (
  id TEXT PRIMARY KEY,
  repo_path TEXT NOT NULL,
  source_id TEXT NOT NULL,
  client TEXT NOT NULL,
  status TEXT NOT NULL,
  proposal TEXT,
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_ticket_proposals_repo ON agent_ticket_proposals(repo_path, created_at);

CREATE TABLE IF NOT EXISTS spend (
  id TEXT PRIMARY KEY,
  repo_path TEXT NOT NULL,
  category TEXT NOT NULL,
  label TEXT NOT NULL,
  ref_id TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS spend_repo ON spend(repo_path, ts);

CREATE TABLE IF NOT EXISTS merge_gate_accepted (
  repo_path TEXT NOT NULL,
  test_id TEXT NOT NULL,
  ticket_key TEXT NOT NULL,
  source_id TEXT,
  accepted_at TEXT NOT NULL,
  PRIMARY KEY (repo_path, test_id)
);
`;
var Database = class {
	db;
	/**
	* The spend ledger was made by this start: what earlier builds spent outside runs has been copied into it from
	* the conversations and outside agents' proposals, and the caller may copy in what lives in other files (logs).
	*/
	spendLedgerCreated;
	/**
	* Told what is about to be deleted, in full, just before it goes: the project's history keeps it. A failure here
	* never stops the delete.
	*/
	onDelete = null;
	deleting(deleted) {
		try {
			this.onDelete?.(deleted);
		} catch {}
	}
	constructor(filePath) {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		this.db = new DatabaseSync(filePath);
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.spendLedgerCreated = !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'spend'").get();
		this.db.exec(SCHEMA);
		this.migrate();
		if (this.spendLedgerCreated) this.backfillSpend();
	}
	/** Additive migrations for databases created by earlier builds. */
	migrate() {
		if (!new Set(this.db.prepare("PRAGMA table_info(run_diagnosis_messages)").all().map((c) => c.name)).has("thread")) this.db.exec("ALTER TABLE run_diagnosis_messages ADD COLUMN thread TEXT NOT NULL DEFAULT ''");
		if (!new Set(this.db.prepare("PRAGMA table_info(requirement_tickets)").all().map((c) => c.name)).has("kind")) this.db.exec("ALTER TABLE requirement_tickets ADD COLUMN kind TEXT NOT NULL DEFAULT 'work'");
		const questionCols = new Set(this.db.prepare("PRAGMA table_info(requirements_questions)").all().map((c) => c.name));
		if (!questionCols.has("recommendation")) this.db.exec("ALTER TABLE requirements_questions ADD COLUMN recommendation TEXT");
		if (!questionCols.has("ready_ids")) this.db.exec("ALTER TABLE requirements_questions ADD COLUMN ready_ids TEXT NOT NULL DEFAULT '[]'");
		if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run_diagnoses'").get()) this.db.exec(`INSERT OR IGNORE INTO run_diagnosis_threads (run_id, thread, title, session_id, cost_usd, session_cost_usd, created_at, updated_at)
           SELECT run_id, '', '', session_id, cost_usd, session_cost_usd, updated_at, updated_at FROM run_diagnoses;
         DROP TABLE run_diagnoses;`);
		const cols = new Set(this.db.prepare("PRAGMA table_info(tickets)").all().map((c) => c.name));
		if (cols.has("jira_key")) {
			this.db.exec("ALTER TABLE tickets RENAME COLUMN jira_key TO ticket_key");
			this.db.exec("ALTER TABLE tickets RENAME COLUMN jira_id TO external_id");
		}
		if (!cols.has("source_id")) this.db.exec("ALTER TABLE tickets ADD COLUMN source_id TEXT");
		if (!cols.has("depends_on")) this.db.exec("ALTER TABLE tickets ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]'");
		if (!cols.has("extra_depends_on")) this.db.exec("ALTER TABLE tickets ADD COLUMN extra_depends_on TEXT NOT NULL DEFAULT '[]'");
		if (!cols.has("workflow_config")) this.db.exec("ALTER TABLE tickets ADD COLUMN workflow_config TEXT");
		if (!cols.has("auto_accept")) this.db.exec("ALTER TABLE tickets ADD COLUMN auto_accept INTEGER");
		if (!new Set(this.db.prepare("PRAGMA table_info(chains)").all().map((c) => c.name)).has("auto_accept")) this.db.exec("ALTER TABLE chains ADD COLUMN auto_accept INTEGER NOT NULL DEFAULT 0");
		this.db.exec("DROP INDEX IF EXISTS tickets_jira_key");
		this.db.exec("DROP INDEX IF EXISTS tickets_ticket_key");
		this.db.exec("CREATE INDEX IF NOT EXISTS tickets_source ON tickets(source_id, external_id)");
		const runCols = new Set(this.db.prepare("PRAGMA table_info(runs)").all().map((c) => c.name));
		if (!runCols.has("branch_state")) this.db.exec("ALTER TABLE runs ADD COLUMN branch_state TEXT NOT NULL DEFAULT 'open'");
		if (!runCols.has("remote")) this.db.exec("ALTER TABLE runs ADD COLUMN remote TEXT");
		if (!runCols.has("pushed_at")) this.db.exec("ALTER TABLE runs ADD COLUMN pushed_at TEXT");
		if (!runCols.has("base_branches")) this.db.exec("ALTER TABLE runs ADD COLUMN base_branches TEXT NOT NULL DEFAULT '[]'");
		if (!runCols.has("base_ref")) this.db.exec("ALTER TABLE runs ADD COLUMN base_ref TEXT");
		if (!runCols.has("stack_resolutions")) this.db.exec("ALTER TABLE runs ADD COLUMN stack_resolutions TEXT NOT NULL DEFAULT '[]'");
		if (!runCols.has("group_id")) this.db.exec("ALTER TABLE runs ADD COLUMN group_id TEXT");
		if (!runCols.has("ticket_start_ref")) this.db.exec("ALTER TABLE runs ADD COLUMN ticket_start_ref TEXT");
		if (!runCols.has("ticket_end_ref")) this.db.exec("ALTER TABLE runs ADD COLUMN ticket_end_ref TEXT");
		const groupCols = new Set(this.db.prepare("PRAGMA table_info(ticket_groups)").all().map((c) => c.name));
		if (!groupCols.has("base_ref")) this.db.exec("ALTER TABLE ticket_groups ADD COLUMN base_ref TEXT");
		if (!groupCols.has("waiting_on")) this.db.exec("ALTER TABLE ticket_groups ADD COLUMN waiting_on TEXT");
		if (!groupCols.has("base_branches")) this.db.exec("ALTER TABLE ticket_groups ADD COLUMN base_branches TEXT NOT NULL DEFAULT '[]'");
		if (!groupCols.has("fixups")) this.db.exec("ALTER TABLE ticket_groups ADD COLUMN fixups TEXT NOT NULL DEFAULT '[]'");
		if (!groupCols.has("plan")) this.db.exec("ALTER TABLE ticket_groups ADD COLUMN plan TEXT");
		if (!groupCols.has("planner_costs")) this.db.exec("ALTER TABLE ticket_groups ADD COLUMN planner_costs TEXT NOT NULL DEFAULT '{}'");
		if (!groupCols.has("code_review")) this.db.exec("ALTER TABLE ticket_groups ADD COLUMN code_review TEXT");
		if (!groupCols.has("code_review_costs")) this.db.exec("ALTER TABLE ticket_groups ADD COLUMN code_review_costs TEXT NOT NULL DEFAULT '{}'");
		if (!groupCols.has("follow_ups")) this.db.exec("ALTER TABLE ticket_groups ADD COLUMN follow_ups TEXT NOT NULL DEFAULT '[]'");
		if (!groupCols.has("dismissed_findings")) this.db.exec("ALTER TABLE ticket_groups ADD COLUMN dismissed_findings TEXT NOT NULL DEFAULT '[]'");
		const convCols = new Set(this.db.prepare("PRAGMA table_info(requirements_conversations)").all().map((c) => c.name));
		if (!convCols.has("started_by")) this.db.exec("ALTER TABLE requirements_conversations ADD COLUMN started_by TEXT");
		if (!convCols.has("context_tokens")) this.db.exec("ALTER TABLE requirements_conversations ADD COLUMN context_tokens INTEGER NOT NULL DEFAULT 0");
		if (!convCols.has("seen_requirements")) this.db.exec("ALTER TABLE requirements_conversations ADD COLUMN seen_requirements TEXT");
		if (!convCols.has("session_cost_usd")) {
			this.db.exec("ALTER TABLE requirements_conversations ADD COLUMN session_cost_usd REAL NOT NULL DEFAULT 0");
			this.correctConversationCosts();
		}
		const msgCols = new Set(this.db.prepare("PRAGMA table_info(requirements_messages)").all().map((c) => c.name));
		if (!msgCols.has("author")) this.db.exec("ALTER TABLE requirements_messages ADD COLUMN author TEXT");
		if (!msgCols.has("attachments")) this.db.exec("ALTER TABLE requirements_messages ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'");
	}
	/**
	* Earlier builds took the cost a resumed session reported as the reply's own, but the SDK carries a session's cost
	* over, so each reply stored the conversation's cost so far and the conversation added those up. This turns each
	* reply's figure back into what it added, sets the conversation's total to their sum, keeps the session's last
	* total for the next reply to count from, and rewrites the conversation's spend as one charge per reply. Runs
	* once, when the column for that last total is added.
	*/
	correctConversationCosts() {
		const conversations = this.db.prepare("SELECT id, repo_path, title FROM requirements_conversations").all();
		const replies = this.db.prepare("SELECT id, cost_usd, ts FROM requirements_messages WHERE conversation_id = ? AND role = 'agent' AND cost_usd > 0 ORDER BY ts");
		const setReply = this.db.prepare("UPDATE requirements_messages SET cost_usd = ? WHERE id = ?");
		const setConversation = this.db.prepare("UPDATE requirements_conversations SET cost_usd = ?, session_cost_usd = ? WHERE id = ?");
		const dropSpend = this.db.prepare("DELETE FROM spend WHERE category = 'elicitation' AND ref_id = ?");
		this.db.exec("BEGIN");
		try {
			for (const c of conversations) {
				let before = 0;
				let total = 0;
				const charges = [];
				for (const r of replies.all(String(c.id))) {
					const reported = Number(r.cost_usd);
					const own = replyCostUsd(reported, before);
					before = reported;
					total += own;
					setReply.run(own, String(r.id));
					if (own > 0) charges.push({
						id: `reply-${String(r.id)}`,
						repoPath: String(c.repo_path),
						category: "elicitation",
						label: String(c.title),
						refId: String(c.id),
						costUsd: own,
						inputTokens: 0,
						outputTokens: 0,
						ts: String(r.ts)
					});
				}
				setConversation.run(total, before, String(c.id));
				if (!this.spendLedgerCreated) {
					dropSpend.run(String(c.id));
					for (const charge of charges) this.addSpend(charge);
				}
			}
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
	}
	/** Copies what earlier builds recorded of spending outside runs into a new ledger, so the totals start complete. */
	backfillSpend() {
		const conversations = this.db.prepare("SELECT id, repo_path, title, cost_usd, updated_at FROM requirements_conversations WHERE cost_usd > 0").all();
		for (const c of conversations) this.addSpend({
			id: `backfill-conversation-${c.id}`,
			repoPath: String(c.repo_path),
			category: "elicitation",
			label: String(c.title),
			refId: String(c.id),
			costUsd: Number(c.cost_usd),
			inputTokens: 0,
			outputTokens: 0,
			ts: String(c.updated_at)
		});
		for (const p of this.listAgentProposals()) {
			const cost = p.proposal?.costUsd ?? 0;
			if (cost > 0) this.addSpend({
				id: `backfill-proposal-${p.id}`,
				repoPath: p.repoPath,
				category: "ticket_creation",
				label: `Proposal for ${p.client}`,
				refId: p.id,
				costUsd: cost,
				inputTokens: 0,
				outputTokens: 0,
				ts: p.createdAt
			});
		}
	}
	close() {
		this.db.close();
	}
	listAcceptedFailures(repoPath) {
		return this.db.prepare("SELECT * FROM merge_gate_accepted WHERE repo_path = ? ORDER BY accepted_at, test_id").all(path.resolve(repoPath)).map((r) => ({
			repoPath: String(r.repo_path),
			testId: String(r.test_id),
			ticketKey: String(r.ticket_key),
			sourceId: r.source_id == null ? null : String(r.source_id),
			acceptedAt: String(r.accepted_at)
		}));
	}
	acceptFailure(row) {
		this.db.prepare("INSERT OR REPLACE INTO merge_gate_accepted (repo_path, test_id, ticket_key, source_id, accepted_at) VALUES (?, ?, ?, ?, ?)").run(path.resolve(row.repoPath), row.testId, row.ticketKey, row.sourceId, row.acceptedAt);
	}
	removeAcceptedFailure(repoPath, testId) {
		const row = this.listAcceptedFailures(repoPath).find((r) => r.testId === testId);
		if (row) this.deleting({
			kind: "acceptedFailure",
			id: `${path.resolve(repoPath)}:${testId}`,
			record: {
				repoPath: path.resolve(repoPath),
				testId,
				row
			}
		});
		this.db.prepare("DELETE FROM merge_gate_accepted WHERE repo_path = ? AND test_id = ?").run(path.resolve(repoPath), testId);
	}
	/** Records a charge. An entry with an id already recorded is left as it is. */
	addSpend(e) {
		this.db.prepare(`INSERT OR IGNORE INTO spend (id, repo_path, category, label, ref_id, cost_usd, input_tokens, output_tokens, ts)
         VALUES (@id, @repo_path, @category, @label, @ref_id, @cost_usd, @input_tokens, @output_tokens, @ts)`).run({
			id: e.id,
			repo_path: path.resolve(e.repoPath),
			category: e.category,
			label: e.label,
			ref_id: e.refId,
			cost_usd: e.costUsd,
			input_tokens: e.inputTokens,
			output_tokens: e.outputTokens,
			ts: e.ts
		});
	}
	/** A repository's charges outside its runs, oldest first. */
	listSpend(repoPath) {
		return this.db.prepare("SELECT * FROM spend WHERE repo_path = ? ORDER BY ts ASC").all(path.resolve(repoPath)).map((r) => ({
			id: String(r.id),
			repoPath: String(r.repo_path),
			category: r.category,
			label: String(r.label),
			refId: r.ref_id ?? null,
			costUsd: Number(r.cost_usd ?? 0),
			inputTokens: Number(r.input_tokens ?? 0),
			outputTokens: Number(r.output_tokens ?? 0),
			ts: String(r.ts)
		}));
	}
	/** The steps of the given runs that cost anything: label, type and cost per execution. */
	listStepCosts(runIds) {
		if (!runIds.length) return [];
		const ids = new Set(runIds);
		return this.db.prepare("SELECT run_id, label, node_type, cost_usd, started_at FROM node_executions WHERE cost_usd > 0").all().filter((r) => ids.has(String(r.run_id))).map((r) => ({
			runId: String(r.run_id),
			label: String(r.label),
			nodeType: String(r.node_type),
			costUsd: Number(r.cost_usd),
			startedAt: String(r.started_at)
		}));
	}
	listTickets() {
		return this.db.prepare("SELECT * FROM tickets ORDER BY (factory_state = 'running') DESC, updated_at DESC").all().map(rowToTicket);
	}
	getTicket(id) {
		const row = this.db.prepare("SELECT * FROM tickets WHERE id = ?").get(id);
		return row ? rowToTicket(row) : null;
	}
	getTicketByKey(key) {
		const row = this.db.prepare("SELECT * FROM tickets WHERE ticket_key = ?").get(key);
		return row ? rowToTicket(row) : null;
	}
	/** Finds a ticket from a given source by its native id, falling back to its key. */
	getTicketBySource(sourceId, externalId, key) {
		const byId = this.db.prepare("SELECT * FROM tickets WHERE source_id = ? AND external_id = ?").get(sourceId, externalId);
		if (byId) return rowToTicket(byId);
		const byKey = this.db.prepare("SELECT * FROM tickets WHERE source_id = ? AND ticket_key = ?").get(sourceId, key);
		return byKey ? rowToTicket(byKey) : null;
	}
	upsertTicket(t) {
		this.db.prepare(`INSERT INTO tickets (id, source, source_id, ticket_key, external_id, project_key, summary, description, status, assignee, sprint,
           issue_type, priority, labels, url, figma_links, engineer_prompt, repo_override, depends_on, extra_depends_on, workflow_config, auto_accept, scheduled_at,
           factory_state, active_run_id, created_at, updated_at, synced_at)
         VALUES (@id, @source, @source_id, @ticket_key, @external_id, @project_key, @summary, @description, @status, @assignee, @sprint,
           @issue_type, @priority, @labels, @url, @figma_links, @engineer_prompt, @repo_override, @depends_on, @extra_depends_on, @workflow_config, @auto_accept, @scheduled_at,
           @factory_state, @active_run_id, @created_at, @updated_at, @synced_at)
         ON CONFLICT(id) DO UPDATE SET
           source=excluded.source, source_id=excluded.source_id, ticket_key=excluded.ticket_key, external_id=excluded.external_id, project_key=excluded.project_key,
           summary=excluded.summary, description=excluded.description, status=excluded.status, assignee=excluded.assignee,
           sprint=excluded.sprint, issue_type=excluded.issue_type, priority=excluded.priority, labels=excluded.labels,
           url=excluded.url, figma_links=excluded.figma_links, engineer_prompt=excluded.engineer_prompt,
           repo_override=excluded.repo_override, depends_on=excluded.depends_on, extra_depends_on=excluded.extra_depends_on, workflow_config=excluded.workflow_config, auto_accept=excluded.auto_accept,
           scheduled_at=excluded.scheduled_at, factory_state=excluded.factory_state,
           active_run_id=excluded.active_run_id, updated_at=excluded.updated_at, synced_at=excluded.synced_at`).run(ticketToRow(t));
		return t;
	}
	deleteTicket(id) {
		const ticket = this.getTicket(id);
		if (ticket) this.deleting({
			kind: "ticket",
			id,
			record: ticket
		});
		this.db.prepare("DELETE FROM tickets WHERE id = ?").run(id);
	}
	listRuns() {
		return this.db.prepare("SELECT * FROM runs ORDER BY started_at DESC").all().map(rowToRun);
	}
	getRun(id) {
		const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
		return row ? rowToRun(row) : null;
	}
	/** A ticket's runs, newest first. */
	listRunsForTicket(ticketId) {
		return this.db.prepare("SELECT * FROM runs WHERE ticket_id = ? ORDER BY started_at DESC").all(ticketId).map(rowToRun);
	}
	/** A group's runs, newest first. */
	listRunsForGroup(groupId) {
		return this.db.prepare("SELECT * FROM runs WHERE group_id = ? ORDER BY started_at DESC").all(groupId).map(rowToRun);
	}
	listRunsByStatus(statuses) {
		const marks = statuses.map(() => "?").join(",");
		return this.db.prepare(`SELECT * FROM runs WHERE status IN (${marks})`).all(...statuses).map(rowToRun);
	}
	upsertRun(r) {
		this.db.prepare(`INSERT INTO runs (id, ticket_id, lane_id, lane_name, router_rationale, repo_path, default_branch, base_branches, base_ref, stack_resolutions, branch,
           worktree_path, status, current_node_id, branch_state, remote, pushed_at, cost_usd, input_tokens, output_tokens, started_at,
           finished_at, error, group_id, ticket_start_ref, ticket_end_ref)
         VALUES (@id, @ticket_id, @lane_id, @lane_name, @router_rationale, @repo_path, @default_branch, @base_branches, @base_ref, @stack_resolutions, @branch,
           @worktree_path, @status, @current_node_id, @branch_state, @remote, @pushed_at, @cost_usd, @input_tokens, @output_tokens, @started_at,
           @finished_at, @error, @group_id, @ticket_start_ref, @ticket_end_ref)
         ON CONFLICT(id) DO UPDATE SET
           base_branches=excluded.base_branches, base_ref=excluded.base_ref, stack_resolutions=excluded.stack_resolutions, lane_id=excluded.lane_id, lane_name=excluded.lane_name, router_rationale=excluded.router_rationale,
           branch=excluded.branch, worktree_path=excluded.worktree_path, status=excluded.status,
           current_node_id=excluded.current_node_id, branch_state=excluded.branch_state, remote=excluded.remote,
           pushed_at=excluded.pushed_at, cost_usd=excluded.cost_usd, input_tokens=excluded.input_tokens,
           output_tokens=excluded.output_tokens, finished_at=excluded.finished_at, error=excluded.error,
           group_id=excluded.group_id, ticket_start_ref=excluded.ticket_start_ref, ticket_end_ref=excluded.ticket_end_ref`).run({
			id: r.id,
			ticket_id: r.ticketId,
			lane_id: r.laneId,
			lane_name: r.laneName,
			router_rationale: r.routerRationale,
			repo_path: r.repoPath,
			default_branch: r.defaultBranch,
			base_branches: JSON.stringify(r.baseBranches ?? []),
			base_ref: r.baseRef ?? null,
			stack_resolutions: JSON.stringify(r.stackResolutions ?? []),
			branch: r.branch,
			worktree_path: r.worktreePath,
			status: r.status,
			current_node_id: r.currentNodeId,
			branch_state: r.branchState,
			remote: r.remote,
			pushed_at: r.pushedAt,
			cost_usd: r.costUsd,
			input_tokens: r.inputTokens,
			output_tokens: r.outputTokens,
			started_at: r.startedAt,
			finished_at: r.finishedAt,
			error: r.error,
			group_id: r.groupId ?? null,
			ticket_start_ref: r.ticketStartRef ?? null,
			ticket_end_ref: r.ticketEndRef ?? null
		});
		return r;
	}
	listNodeExecutions(runId) {
		return this.db.prepare("SELECT * FROM node_executions WHERE run_id = ? ORDER BY started_at ASC").all(runId).map(rowToNode);
	}
	countNodeAttempts(runId, nodeId) {
		const row = this.db.prepare("SELECT COUNT(*) AS n FROM node_executions WHERE run_id = ? AND node_id = ?").get(runId, nodeId);
		return Number(row.n);
	}
	/**
	* Closes node executions still marked running or waiting in runs that have stopped: a failed run's become
	* failed, and a cancelled or paused run's cancelled (a paused run starts the step again when it resumes). Runs
	* stopped by an app restart, or by earlier builds, leave them open.
	*/
	closeStoppedRunNodes() {
		return this.db.prepare(`UPDATE node_executions
         SET status = CASE (SELECT status FROM runs WHERE runs.id = node_executions.run_id)
               WHEN 'failed' THEN 'failed' ELSE 'cancelled' END,
             finished_at = COALESCE(finished_at, (SELECT finished_at FROM runs WHERE runs.id = node_executions.run_id), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
             summary = COALESCE(summary, (SELECT error FROM runs WHERE runs.id = node_executions.run_id), 'paused')
         WHERE status IN ('running', 'waiting')
           AND run_id IN (SELECT id FROM runs WHERE status IN ('failed', 'cancelled', 'paused'))`).run().changes;
	}
	upsertNodeExecution(n) {
		this.db.prepare(`INSERT INTO node_executions (id, run_id, node_id, node_type, label, attempt, status, started_at, finished_at,
           cost_usd, input_tokens, output_tokens, summary)
         VALUES (@id, @run_id, @node_id, @node_type, @label, @attempt, @status, @started_at, @finished_at,
           @cost_usd, @input_tokens, @output_tokens, @summary)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, finished_at=excluded.finished_at,
           cost_usd=excluded.cost_usd, input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
           summary=excluded.summary`).run({
			id: n.id,
			run_id: n.runId,
			node_id: n.nodeId,
			node_type: n.nodeType,
			label: n.label,
			attempt: n.attempt,
			status: n.status,
			started_at: n.startedAt,
			finished_at: n.finishedAt,
			cost_usd: n.costUsd,
			input_tokens: n.inputTokens,
			output_tokens: n.outputTokens,
			summary: n.summary
		});
		return n;
	}
	appendEvent(runId, type, nodeId, payload) {
		const ts = (/* @__PURE__ */ new Date()).toISOString();
		const result = this.db.prepare("INSERT INTO run_events (run_id, ts, type, node_id, payload) VALUES (?, ?, ?, ?, ?)").run(runId, ts, type, nodeId, JSON.stringify(payload));
		return {
			id: Number(result.lastInsertRowid),
			runId,
			ts,
			type,
			nodeId,
			payload
		};
	}
	listEvents(runId, limit = 2e3) {
		return this.db.prepare("SELECT * FROM run_events WHERE run_id = ? ORDER BY id ASC LIMIT ?").all(runId, limit).map(rowToEvent);
	}
	/** A step's events in a run, every attempt of it, oldest first. */
	listNodeEvents(runId, nodeId) {
		return this.db.prepare("SELECT * FROM run_events WHERE run_id = ? AND node_id = ? ORDER BY id ASC").all(runId, nodeId).map(rowToEvent);
	}
	/** The run's last `limit` events, oldest first. */
	listRecentEvents(runId, limit) {
		return this.db.prepare("SELECT * FROM (SELECT * FROM run_events WHERE run_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC").all(runId, limit).map(rowToEvent);
	}
	listChains(statuses) {
		return (statuses ? this.db.prepare(`SELECT * FROM chains WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY created_at ASC`).all(...statuses) : this.db.prepare("SELECT * FROM chains ORDER BY created_at ASC").all()).map(rowToChain);
	}
	getChain(id) {
		const row = this.db.prepare("SELECT * FROM chains WHERE id = ?").get(id);
		return row ? rowToChain(row) : null;
	}
	upsertChain(c) {
		this.db.prepare(`INSERT INTO chains (id, target_ticket_id, ticket_ids, auto_accept, status, error, created_at, finished_at)
         VALUES (@id, @target_ticket_id, @ticket_ids, @auto_accept, @status, @error, @created_at, @finished_at)
         ON CONFLICT(id) DO UPDATE SET ticket_ids=excluded.ticket_ids, status=excluded.status, error=excluded.error,
           finished_at=excluded.finished_at`).run({
			id: c.id,
			target_ticket_id: c.targetTicketId,
			ticket_ids: JSON.stringify(c.ticketIds),
			auto_accept: c.autoAccept ? 1 : 0,
			status: c.status,
			error: c.error,
			created_at: c.createdAt,
			finished_at: c.finishedAt
		});
		return c;
	}
	/** Groups, oldest first: of one project when `repoPath` is given, in the given statuses when those are. */
	listGroups(opts = {}) {
		const where = [];
		const args = [];
		if (opts.repoPath) where.push("repo_path = ?"), args.push(opts.repoPath);
		if (opts.statuses) where.push(`status IN (${opts.statuses.map(() => "?").join(",")})`), args.push(...opts.statuses);
		const sql = `SELECT * FROM ticket_groups${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC`;
		return this.db.prepare(sql).all(...args).map(rowToGroup);
	}
	getGroup(id) {
		const row = this.db.prepare("SELECT * FROM ticket_groups WHERE id = ?").get(id);
		return row ? rowToGroup(row) : null;
	}
	/** The group the ticket belongs to that has not finished, if any: a ticket is in at most one. */
	openGroupOf(ticketId) {
		return this.listGroups({ statuses: OPEN_GROUP_STATUSES }).find((g) => g.ticketIds.includes(ticketId)) ?? null;
	}
	upsertGroup(g) {
		this.db.prepare(`INSERT INTO ticket_groups (id, repo_path, name, ticket_ids, status, auto_accept, branch, worktree_path, base_ref,
           base_branches, fixups, plan, planner_costs, code_review, code_review_costs, follow_ups, dismissed_findings, plan_path, committed, waiting_on, error,
           created_at, updated_at, finished_at)
         VALUES (@id, @repo_path, @name, @ticket_ids, @status, @auto_accept, @branch, @worktree_path, @base_ref,
           @base_branches, @fixups, @plan, @planner_costs, @code_review, @code_review_costs, @follow_ups, @dismissed_findings, @plan_path, @committed, @waiting_on, @error,
           @created_at, @updated_at, @finished_at)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, ticket_ids=excluded.ticket_ids, status=excluded.status,
           auto_accept=excluded.auto_accept, branch=excluded.branch, worktree_path=excluded.worktree_path,
           base_ref=excluded.base_ref, base_branches=excluded.base_branches, fixups=excluded.fixups, plan=excluded.plan, planner_costs=excluded.planner_costs, code_review=excluded.code_review,
           code_review_costs=excluded.code_review_costs, follow_ups=excluded.follow_ups, dismissed_findings=excluded.dismissed_findings, plan_path=excluded.plan_path, committed=excluded.committed, waiting_on=excluded.waiting_on, error=excluded.error,
           updated_at=excluded.updated_at, finished_at=excluded.finished_at`).run({
			id: g.id,
			repo_path: g.repoPath,
			name: g.name,
			ticket_ids: JSON.stringify(g.ticketIds),
			status: g.status,
			auto_accept: g.autoAccept ? 1 : 0,
			branch: g.branch,
			worktree_path: g.worktreePath,
			base_ref: g.baseRef,
			base_branches: JSON.stringify(g.baseBranches ?? []),
			fixups: JSON.stringify(g.fixups ?? []),
			plan: g.plan ?? null,
			planner_costs: JSON.stringify(g.plannerCosts ?? {}),
			code_review: g.codeReview ? JSON.stringify(g.codeReview) : null,
			code_review_costs: JSON.stringify(g.codeReviewCosts ?? {}),
			follow_ups: JSON.stringify(g.followUps ?? []),
			dismissed_findings: JSON.stringify(g.dismissedFindings ?? []),
			plan_path: g.planPath,
			committed: g.committed,
			waiting_on: g.waitingOn ?? null,
			error: g.error,
			created_at: g.createdAt,
			updated_at: g.updatedAt,
			finished_at: g.finishedAt
		});
		return g;
	}
	deleteGroup(id) {
		const group = this.getGroup(id);
		if (group) this.deleting({
			kind: "group",
			id,
			record: group
		});
		this.db.prepare("DELETE FROM ticket_groups WHERE id = ?").run(id);
	}
	/** A repository's conversations, most recently used first. `busy` is the service's to fill in. */
	listRequirementsConversations(repoPath) {
		return this.db.prepare("SELECT * FROM requirements_conversations WHERE repo_path = ? ORDER BY updated_at DESC").all(path.resolve(repoPath)).map(rowToConversation);
	}
	getRequirementsConversation(id) {
		const row = this.db.prepare("SELECT * FROM requirements_conversations WHERE id = ?").get(id);
		return row ? rowToConversation(row) : null;
	}
	/** What the conversation's agent session holds: how big it has grown, and which requirement file versions it has seen. */
	getRequirementsSessionState(conversationId) {
		const row = this.db.prepare("SELECT context_tokens, seen_requirements FROM requirements_conversations WHERE id = ?").get(conversationId);
		let seen = null;
		try {
			const parsed = row?.seen_requirements ? JSON.parse(String(row.seen_requirements)) : null;
			if (parsed && typeof parsed.sessionId === "string" && parsed.files && typeof parsed.files === "object") seen = parsed;
		} catch {
			seen = null;
		}
		return {
			contextTokens: Number(row?.context_tokens ?? 0),
			seen
		};
	}
	setRequirementsSessionState(conversationId, state) {
		this.db.prepare("UPDATE requirements_conversations SET context_tokens = ?, seen_requirements = ? WHERE id = ?").run(Math.round(state.contextTokens), state.seen ? JSON.stringify(state.seen) : null, conversationId);
	}
	upsertRequirementsConversation(c) {
		this.db.prepare(`INSERT INTO requirements_conversations (id, repo_path, title, session_id, cost_usd, session_cost_usd, started_by, created_at, updated_at)
         VALUES (@id, @repo_path, @title, @session_id, @cost_usd, @session_cost_usd, @started_by, @created_at, @updated_at)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, session_id=excluded.session_id, cost_usd=excluded.cost_usd,
           session_cost_usd=excluded.session_cost_usd, updated_at=excluded.updated_at`).run({
			id: c.id,
			repo_path: path.resolve(c.repoPath),
			title: c.title,
			session_id: c.sessionId,
			cost_usd: c.costUsd,
			session_cost_usd: c.sessionCostUsd ?? 0,
			started_by: c.startedBy ?? null,
			created_at: c.createdAt,
			updated_at: c.updatedAt
		});
		return c;
	}
	/** Removes a conversation with its messages. */
	deleteRequirementsConversation(id) {
		const conversation = this.getRequirementsConversation(id);
		if (conversation) this.deleting({
			kind: "conversation",
			id,
			record: {
				conversation,
				messages: this.listRequirementsMessages(id)
			}
		});
		this.db.prepare("DELETE FROM requirements_messages WHERE conversation_id = ?").run(id);
		this.db.prepare("DELETE FROM requirements_questions WHERE conversation_id = ?").run(id);
		this.db.prepare("DELETE FROM requirements_conversations WHERE id = ?").run(id);
	}
	/** A conversation's questions, in the order asked. */
	listRequirementsQuestions(conversationId) {
		return this.db.prepare("SELECT * FROM requirements_questions WHERE conversation_id = ? ORDER BY number ASC").all(conversationId).map(rowToQuestion);
	}
	upsertRequirementsQuestion(q) {
		this.db.prepare(`INSERT INTO requirements_questions (conversation_id, number, text, requirement_ids, recommendation, ready_ids, status, answer, answered_by, message_id, created_at, updated_at)
         VALUES (@conversation_id, @number, @text, @requirement_ids, @recommendation, @ready_ids, @status, @answer, @answered_by, @message_id, @created_at, @updated_at)
         ON CONFLICT(conversation_id, number) DO UPDATE SET status=excluded.status, answer=excluded.answer,
           answered_by=excluded.answered_by, updated_at=excluded.updated_at`).run({
			conversation_id: q.conversationId,
			number: q.number,
			text: q.text,
			requirement_ids: JSON.stringify(q.requirementIds),
			recommendation: q.recommendation,
			ready_ids: JSON.stringify(q.readyIds),
			status: q.status,
			answer: q.answer,
			answered_by: q.answeredBy,
			message_id: q.messageId,
			created_at: q.createdAt,
			updated_at: q.updatedAt
		});
		return q;
	}
	listRequirementsMessages(conversationId) {
		return this.db.prepare("SELECT * FROM requirements_messages WHERE conversation_id = ? ORDER BY ts ASC, rowid ASC").all(conversationId).map(rowToMessage);
	}
	upsertRequirementsMessage(m) {
		this.db.prepare(`INSERT INTO requirements_messages (id, conversation_id, role, author, text, activity, files, attachments, error, cost_usd, ts)
         VALUES (@id, @conversation_id, @role, @author, @text, @activity, @files, @attachments, @error, @cost_usd, @ts)
         ON CONFLICT(id) DO UPDATE SET text=excluded.text, activity=excluded.activity, files=excluded.files,
           error=excluded.error, cost_usd=excluded.cost_usd`).run({
			id: m.id,
			conversation_id: m.conversationId,
			role: m.role,
			author: m.author ?? null,
			text: m.text,
			activity: JSON.stringify(m.activity),
			files: JSON.stringify(m.files),
			attachments: JSON.stringify(m.attachments ?? []),
			error: m.error,
			cost_usd: m.costUsd,
			ts: m.ts
		});
		return m;
	}
	/** One conversation about a run: its agent session and what it has cost. Null before its first message. */
	getDiagnosis(runId, thread = "") {
		const r = this.db.prepare("SELECT * FROM run_diagnosis_threads WHERE run_id = ? AND thread = ?").get(runId, thread);
		return r ? rowToDiagnosisSession(r) : null;
	}
	/** Every conversation about a run, oldest first. */
	listDiagnoses(runId) {
		return this.db.prepare("SELECT * FROM run_diagnosis_threads WHERE run_id = ? ORDER BY created_at ASC, rowid ASC").all(runId).map(rowToDiagnosisSession);
	}
	upsertDiagnosis(d) {
		this.db.prepare(`INSERT INTO run_diagnosis_threads (run_id, thread, title, session_id, cost_usd, session_cost_usd, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, thread) DO UPDATE SET session_id=excluded.session_id, cost_usd=excluded.cost_usd,
           session_cost_usd=excluded.session_cost_usd, updated_at=excluded.updated_at`).run(d.runId, d.thread ?? "", d.title ?? "", d.sessionId, d.costUsd, d.sessionCostUsd, d.createdAt ?? d.updatedAt, d.updatedAt);
	}
	/** Removes one conversation about a run with its messages; every one of them when `thread` is not given. */
	deleteDiagnosis(runId, thread) {
		const threads = thread === void 0 ? [.../* @__PURE__ */ new Set([...this.listDiagnoses(runId).map((d) => d.thread), ...this.listDiagnosisMessages(runId).map((m) => m.thread ?? "")])] : [thread];
		for (const t of threads) {
			const diagnosis = this.getDiagnosis(runId, t);
			const messages = this.listDiagnosisMessages(runId).filter((m) => (m.thread ?? "") === t);
			if (diagnosis || messages.length) this.deleting({
				kind: "diagnosis",
				id: t ? `${runId}/${t}` : runId,
				record: {
					runId,
					diagnosis,
					messages
				}
			});
			this.db.prepare("DELETE FROM run_diagnosis_messages WHERE run_id = ? AND thread = ?").run(runId, t);
			this.db.prepare("DELETE FROM run_diagnosis_threads WHERE run_id = ? AND thread = ?").run(runId, t);
		}
	}
	/** Every message about a run, in every conversation, oldest first. */
	listDiagnosisMessages(runId) {
		return this.db.prepare("SELECT * FROM run_diagnosis_messages WHERE run_id = ? ORDER BY ts ASC, rowid ASC").all(runId).map((r) => ({
			id: String(r.id),
			runId: String(r.run_id),
			role: r.role,
			text: String(r.text ?? ""),
			activity: JSON.parse(String(r.activity ?? "[]")),
			pending: false,
			error: r.error ?? null,
			costUsd: Number(r.cost_usd ?? 0),
			ts: String(r.ts),
			thread: String(r.thread ?? "")
		}));
	}
	upsertDiagnosisMessage(m) {
		this.db.prepare(`INSERT INTO run_diagnosis_messages (id, run_id, role, text, activity, error, cost_usd, ts, thread) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET text=excluded.text, activity=excluded.activity, error=excluded.error, cost_usd=excluded.cost_usd`).run(m.id, m.runId, m.role, m.text, JSON.stringify(m.activity), m.error, m.costUsd, m.ts, m.thread ?? "");
	}
	/** A repository's proposals from outside agents, oldest first; every repository's when none is given. */
	listAgentProposals(repoPath) {
		return (repoPath ? this.db.prepare("SELECT * FROM agent_ticket_proposals WHERE repo_path = ? ORDER BY created_at ASC").all(path.resolve(repoPath)) : this.db.prepare("SELECT * FROM agent_ticket_proposals ORDER BY created_at ASC").all()).map(rowToAgentProposal);
	}
	getAgentProposal(id) {
		const row = this.db.prepare("SELECT * FROM agent_ticket_proposals WHERE id = ?").get(id);
		return row ? rowToAgentProposal(row) : null;
	}
	upsertAgentProposal(p) {
		this.db.prepare(`INSERT INTO agent_ticket_proposals (id, repo_path, source_id, client, status, proposal, result, error, created_at, updated_at)
         VALUES (@id, @repo_path, @source_id, @client, @status, @proposal, @result, @error, @created_at, @updated_at)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, proposal=excluded.proposal, result=excluded.result,
           error=excluded.error, updated_at=excluded.updated_at`).run({
			id: p.id,
			repo_path: path.resolve(p.repoPath),
			source_id: p.sourceId,
			client: p.client,
			status: p.status,
			proposal: p.proposal ? JSON.stringify(p.proposal) : null,
			result: p.result ? JSON.stringify(p.result) : null,
			error: p.error,
			created_at: p.createdAt,
			updated_at: p.updatedAt
		});
		return p;
	}
	/** Every ticket written for the repository's requirements, oldest first. */
	/**
	* A ticket moved to another source under a new key: the rows that name it by source and key (requirements written
	* as it, tests accepted at the merge gate with it as their bug ticket) follow it.
	*/
	retargetTicketKey(from, to) {
		this.db.prepare("UPDATE OR REPLACE requirement_tickets SET source_id = ?, ticket_key = ?, ticket_url = ? WHERE source_id = ? AND ticket_key = ?").run(to.sourceId, to.key, to.url, from.sourceId, from.key);
		this.db.prepare("UPDATE merge_gate_accepted SET source_id = ?, ticket_key = ? WHERE source_id = ? AND ticket_key = ?").run(to.sourceId, to.key, from.sourceId, from.key);
	}
	listRequirementTickets(repoPath) {
		return this.db.prepare("SELECT * FROM requirement_tickets WHERE repo_path = ? ORDER BY created_at ASC").all(path.resolve(repoPath)).map((r) => ({
			repoPath: String(r.repo_path),
			requirementId: String(r.requirement_id),
			sourceId: String(r.source_id),
			ticketKey: String(r.ticket_key),
			ticketUrl: r.ticket_url ?? null,
			contentHash: String(r.content_hash),
			createdAt: String(r.created_at),
			kind: r.kind === "test" ? "test" : "work"
		}));
	}
	upsertRequirementTicket(link) {
		this.db.prepare(`INSERT INTO requirement_tickets (repo_path, requirement_id, source_id, ticket_key, ticket_url, content_hash, created_at, kind)
         VALUES (@repo_path, @requirement_id, @source_id, @ticket_key, @ticket_url, @content_hash, @created_at, @kind)
         ON CONFLICT(repo_path, requirement_id, source_id, ticket_key) DO UPDATE SET ticket_url=excluded.ticket_url,
           content_hash=excluded.content_hash, created_at=excluded.created_at, kind=excluded.kind`).run({
			repo_path: path.resolve(link.repoPath),
			requirement_id: link.requirementId,
			source_id: link.sourceId,
			ticket_key: link.ticketKey,
			ticket_url: link.ticketUrl,
			content_hash: link.contentHash,
			created_at: link.createdAt,
			kind: link.kind ?? "work"
		});
	}
	/**
	* What the database keeps about one project besides its tickets: its runs, groups, conversations and chains. A
	* row belongs to the project when `inProject` says so of its repository path; `ticketIds` are the project's
	* tickets, whose runs and chains are the project's wherever they ran.
	*/
	projectRows(ticketIds, inProject) {
		const tickets = new Set(ticketIds);
		const groups = this.listGroups().filter((g) => inProject(g.repoPath));
		const groupIds = new Set(groups.map((g) => g.id));
		return {
			runs: this.listRuns().filter((r) => inProject(r.repoPath) || tickets.has(r.ticketId) || r.groupId != null && groupIds.has(r.groupId)),
			groups,
			conversationIds: this.db.prepare("SELECT id, repo_path FROM requirements_conversations").all().filter((r) => inProject(String(r.repo_path))).map((r) => String(r.id)),
			chains: this.listChains().filter((c) => tickets.has(c.targetTicketId) || c.ticketIds.some((id) => tickets.has(id))),
			proposalIds: this.listAgentProposals().filter((p) => inProject(p.repoPath)).map((p) => p.id)
		};
	}
	/**
	* Deletes everything kept about one project, for good: its tickets, its runs with their steps, events, saved state
	* and diagnoses, the chains and groups of its tickets, its conversations, requirement links, outside agents'
	* proposals, spend and accepted test failures (see `projectRows` for what belongs to it). Nothing is handed to the
	* history first: the project's history is deleted with it. All of it goes or none does. Returns what went.
	*/
	deleteProjectData(ticketIds, inProject) {
		const rows = this.projectRows(ticketIds, inProject);
		const each = (sql, values) => {
			const statement = this.db.prepare(sql);
			for (const v of values) statement.run(v);
		};
		const runIds = rows.runs.map((r) => r.id);
		this.db.exec("BEGIN");
		try {
			for (const table of [
				"node_executions",
				"run_events",
				"run_state",
				"run_diagnosis_threads",
				"run_diagnosis_messages"
			]) each(`DELETE FROM ${table} WHERE run_id = ?`, runIds);
			each("DELETE FROM runs WHERE id = ?", runIds);
			each("DELETE FROM chains WHERE id = ?", rows.chains.map((c) => c.id));
			for (const table of ["requirements_messages", "requirements_questions"]) each(`DELETE FROM ${table} WHERE conversation_id = ?`, rows.conversationIds);
			each("DELETE FROM tickets WHERE id = ?", ticketIds);
			for (const table of [
				"ticket_groups",
				"requirements_conversations",
				"requirement_tickets",
				"agent_ticket_proposals",
				"spend",
				"merge_gate_accepted"
			]) {
				const paths = this.db.prepare(`SELECT DISTINCT repo_path FROM ${table}`).all().map((r) => String(r.repo_path)).filter(inProject);
				each(`DELETE FROM ${table} WHERE repo_path = ?`, paths);
			}
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
		return rows;
	}
	saveRunState(runId, state) {
		this.db.prepare("INSERT INTO run_state (run_id, state) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET state=excluded.state").run(runId, JSON.stringify(state));
	}
	loadRunState(runId) {
		const row = this.db.prepare("SELECT state FROM run_state WHERE run_id = ?").get(runId);
		return row ? JSON.parse(String(row.state)) : null;
	}
};
function rowToTicket(r) {
	return {
		id: String(r.id),
		source: r.source,
		sourceId: r.source_id ?? null,
		key: r.ticket_key ?? null,
		externalId: r.external_id ?? null,
		projectKey: r.project_key ?? null,
		summary: String(r.summary),
		description: String(r.description ?? ""),
		status: r.status ?? null,
		assignee: r.assignee ?? null,
		sprint: r.sprint ?? null,
		issueType: r.issue_type ?? null,
		priority: r.priority ?? null,
		labels: JSON.parse(String(r.labels ?? "[]")),
		url: r.url ?? null,
		figmaLinks: JSON.parse(String(r.figma_links ?? "[]")),
		engineerPrompt: String(r.engineer_prompt ?? ""),
		repoOverride: r.repo_override ?? null,
		dependsOn: JSON.parse(String(r.depends_on ?? "[]")),
		extraDependsOn: JSON.parse(String(r.extra_depends_on ?? "[]")),
		workflowConfig: r.workflow_config ? normalizeTicketWorkflowConfig(JSON.parse(String(r.workflow_config))) : null,
		autoAccept: r.auto_accept === null || r.auto_accept === void 0 ? null : Boolean(r.auto_accept),
		scheduledAt: r.scheduled_at ?? null,
		factoryState: r.factory_state,
		activeRunId: r.active_run_id ?? null,
		createdAt: String(r.created_at),
		updatedAt: String(r.updated_at),
		syncedAt: r.synced_at ?? null
	};
}
function ticketToRow(t) {
	return {
		id: t.id,
		source: t.source,
		source_id: t.sourceId,
		ticket_key: t.key,
		external_id: t.externalId,
		project_key: t.projectKey,
		summary: t.summary,
		description: t.description,
		status: t.status,
		assignee: t.assignee,
		sprint: t.sprint,
		issue_type: t.issueType,
		priority: t.priority,
		labels: JSON.stringify(t.labels),
		url: t.url,
		figma_links: JSON.stringify(t.figmaLinks),
		engineer_prompt: t.engineerPrompt,
		repo_override: t.repoOverride,
		depends_on: JSON.stringify(t.dependsOn ?? []),
		extra_depends_on: JSON.stringify(t.extraDependsOn ?? []),
		workflow_config: t.workflowConfig ? JSON.stringify(t.workflowConfig) : null,
		auto_accept: t.autoAccept === null || t.autoAccept === void 0 ? null : t.autoAccept ? 1 : 0,
		scheduled_at: t.scheduledAt,
		factory_state: t.factoryState,
		active_run_id: t.activeRunId,
		created_at: t.createdAt,
		updated_at: t.updatedAt,
		synced_at: t.syncedAt
	};
}
function rowToRun(r) {
	return {
		id: String(r.id),
		ticketId: String(r.ticket_id),
		laneId: r.lane_id ?? null,
		laneName: r.lane_name ?? null,
		routerRationale: r.router_rationale ?? null,
		repoPath: String(r.repo_path),
		defaultBranch: String(r.default_branch),
		baseBranches: JSON.parse(String(r.base_branches ?? "[]")),
		baseRef: r.base_ref ?? null,
		stackResolutions: JSON.parse(String(r.stack_resolutions ?? "[]")),
		branch: r.branch ?? null,
		worktreePath: r.worktree_path ?? null,
		status: r.status,
		currentNodeId: r.current_node_id ?? null,
		branchState: r.branch_state ?? "open",
		remote: r.remote ?? null,
		pushedAt: r.pushed_at ?? null,
		costUsd: Number(r.cost_usd ?? 0),
		inputTokens: Number(r.input_tokens ?? 0),
		outputTokens: Number(r.output_tokens ?? 0),
		startedAt: String(r.started_at),
		finishedAt: r.finished_at ?? null,
		error: r.error ?? null,
		groupId: r.group_id ?? null,
		ticketStartRef: r.ticket_start_ref ?? null,
		ticketEndRef: r.ticket_end_ref ?? null
	};
}
function rowToNode(r) {
	return {
		id: String(r.id),
		runId: String(r.run_id),
		nodeId: String(r.node_id),
		nodeType: r.node_type,
		label: String(r.label),
		attempt: Number(r.attempt),
		status: r.status,
		startedAt: String(r.started_at),
		finishedAt: r.finished_at ?? null,
		costUsd: Number(r.cost_usd ?? 0),
		inputTokens: Number(r.input_tokens ?? 0),
		outputTokens: Number(r.output_tokens ?? 0),
		summary: r.summary ?? null
	};
}
function rowToEvent(r) {
	return {
		id: Number(r.id),
		runId: String(r.run_id),
		ts: String(r.ts),
		type: r.type,
		nodeId: r.node_id ?? null,
		payload: JSON.parse(String(r.payload))
	};
}
function rowToConversation(r) {
	return {
		id: String(r.id),
		repoPath: String(r.repo_path),
		title: String(r.title),
		sessionId: r.session_id ?? null,
		busy: false,
		costUsd: Number(r.cost_usd ?? 0),
		sessionCostUsd: Number(r.session_cost_usd ?? 0),
		startedBy: r.started_by ?? null,
		createdAt: String(r.created_at),
		updatedAt: String(r.updated_at)
	};
}
function rowToAgentProposal(r) {
	return {
		id: String(r.id),
		repoPath: String(r.repo_path),
		sourceId: String(r.source_id),
		client: String(r.client),
		status: r.status,
		proposal: r.proposal ? JSON.parse(String(r.proposal)) : null,
		result: r.result ? JSON.parse(String(r.result)) : null,
		error: r.error ?? null,
		createdAt: String(r.created_at),
		updatedAt: String(r.updated_at)
	};
}
function rowToQuestion(r) {
	return {
		conversationId: String(r.conversation_id),
		number: Number(r.number),
		text: String(r.text),
		requirementIds: JSON.parse(String(r.requirement_ids ?? "[]")),
		recommendation: r.recommendation || null,
		readyIds: JSON.parse(String(r.ready_ids ?? "[]")),
		status: r.status,
		answer: r.answer ?? null,
		answeredBy: r.answered_by ?? null,
		messageId: r.message_id ?? null,
		createdAt: String(r.created_at),
		updatedAt: String(r.updated_at)
	};
}
function rowToMessage(r) {
	return {
		id: String(r.id),
		conversationId: String(r.conversation_id),
		role: r.role,
		author: r.author ?? null,
		text: String(r.text ?? ""),
		activity: JSON.parse(String(r.activity ?? "[]")),
		files: JSON.parse(String(r.files ?? "[]")),
		attachments: JSON.parse(String(r.attachments ?? "[]")),
		pending: false,
		error: r.error ?? null,
		costUsd: Number(r.cost_usd ?? 0),
		ts: String(r.ts)
	};
}
function rowToGroup(r) {
	return {
		id: String(r.id),
		repoPath: String(r.repo_path),
		name: String(r.name),
		ticketIds: JSON.parse(String(r.ticket_ids ?? "[]")),
		status: r.status,
		autoAccept: Boolean(r.auto_accept),
		branch: r.branch ?? null,
		worktreePath: r.worktree_path ?? null,
		baseRef: r.base_ref ?? null,
		baseBranches: JSON.parse(String(r.base_branches ?? "[]")),
		fixups: JSON.parse(String(r.fixups ?? "[]")),
		plan: r.plan ?? null,
		plannerCosts: JSON.parse(String(r.planner_costs ?? "{}")),
		codeReview: r.code_review ? JSON.parse(String(r.code_review)) : null,
		codeReviewCosts: JSON.parse(String(r.code_review_costs ?? "{}")),
		followUps: JSON.parse(String(r.follow_ups ?? "[]")),
		dismissedFindings: JSON.parse(String(r.dismissed_findings ?? "[]")),
		planPath: r.plan_path ?? null,
		committed: Number(r.committed ?? 0),
		waitingOn: r.waiting_on ?? null,
		error: r.error ?? null,
		createdAt: String(r.created_at),
		updatedAt: String(r.updated_at),
		finishedAt: r.finished_at ?? null
	};
}
function rowToChain(r) {
	return {
		id: String(r.id),
		targetTicketId: String(r.target_ticket_id),
		ticketIds: JSON.parse(String(r.ticket_ids ?? "[]")),
		autoAccept: Boolean(r.auto_accept),
		status: r.status,
		error: r.error ?? null,
		createdAt: String(r.created_at),
		finishedAt: r.finished_at ?? null
	};
}
function rowToDiagnosisSession(r) {
	return {
		runId: String(r.run_id),
		thread: String(r.thread ?? ""),
		title: String(r.title ?? ""),
		sessionId: r.session_id ?? null,
		costUsd: Number(r.cost_usd ?? 0),
		sessionCostUsd: Number(r.session_cost_usd ?? 0),
		createdAt: String(r.created_at),
		updatedAt: String(r.updated_at)
	};
}
// src/shared/ipc.ts
var EVENT_CHANNEL = "factory:event";
function channelFor(method) {
	return `factory:${method}`;
}
// src/main/events.ts
/** Broadcasts factory events to every renderer window. */
var EventBus = class {
	listeners = /* @__PURE__ */ new Set();
	emit(event) {
		for (const win of BrowserWindow.getAllWindows()) if (canReceive(win)) win.webContents.send(EVENT_CHANNEL, event);
		for (const l of this.listeners) l(event);
	}
	toast(level, message) {
		this.emit({
			kind: "toast",
			level,
			message
		});
	}
	subscribe(listener) {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
};
/**
* Whether a window has a live page to send events to. While its page is gone (crashed, or between a reload and the
* next page), events are dropped: the page loads the whole state again when it comes back.
*/
function canReceive(win) {
	if (win.isDestroyed()) return false;
	const contents = win.webContents;
	if (contents.isDestroyed() || contents.isCrashed()) return false;
	try {
		const frame = contents.mainFrame;
		return Boolean(frame) && !frame.isDestroyed() && !frame.detached;
	} catch {
		return false;
	}
}
// src/main/sandbox/git.ts
var GitError = class extends Error {
	result;
	constructor(message, result) {
		super(message);
		this.result = result;
	}
};
/** Runs git with the given args in `cwd`. Throws GitError on non-zero exit. */
function git(cwd, args, opts = {}) {
	return new Promise((resolve, reject) => {
		execFile("git", args, {
			cwd,
			maxBuffer: 67108864,
			env: {
				...process.env,
				GIT_TERMINAL_PROMPT: "0"
			}
		}, (error, stdout, stderr) => {
			const result = {
				code: error && "code" in error && typeof error.code === "number" ? error.code : error ? 1 : 0,
				stdout: String(stdout),
				stderr: String(stderr)
			};
			if (error && !opts.allowFailure) reject(new GitError(`git ${args.join(" ")} failed: ${result.stderr.trim() || error.message}`, result));
			else resolve(result);
		});
	});
}
/** Runs a shell command line via the user's shell, streaming output. Never throws on non-zero exit. */
function runShell(command, opts) {
	return new Promise((resolve) => {
		const shell = process.platform === "win32" ? "cmd.exe" : process.env.SHELL || "/bin/sh";
		const args = process.platform === "win32" ? ["/c", command] : ["-lc", command];
		const child = spawn(shell, args, {
			cwd: opts.cwd,
			env: {
				...process.env,
				...opts.env,
				CI: "1",
				FORCE_COLOR: "0"
			},
			stdio: [
				"ignore",
				"pipe",
				"pipe"
			]
		});
		let stdout = "";
		let stderr = "";
		const cap = 2097152;
		child.stdout.on("data", (d) => {
			const s = d.toString();
			if (stdout.length < cap) stdout += s;
			opts.onOutput?.(s, "stdout");
		});
		child.stderr.on("data", (d) => {
			const s = d.toString();
			if (stderr.length < cap) stderr += s;
			opts.onOutput?.(s, "stderr");
		});
		let timer;
		if (opts.timeoutMs) timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs);
		const onAbort = () => child.kill("SIGTERM");
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		child.on("close", (code) => {
			if (timer) clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			resolve({
				code,
				stdout,
				stderr
			});
		});
		child.on("error", (err) => {
			if (timer) clearTimeout(timer);
			resolve({
				code: 127,
				stdout,
				stderr: stderr + String(err)
			});
		});
	});
}
// src/main/projects/identity.ts
/**
* A project's identity is its id: set once, the first time the project is saved, and kept when its key or folder
* changes. Everything the factory keeps about a project for the long term (its history, above all) is filed under
* the id, never under the folder, which is only where the repository is checked out on this machine.
*
* A project that is removed is remembered as a former project, so adding the same repository again (the same remote,
* or the same folder when it has no remote) gives it its old id back and its history carries on.
*/
/**
* The address of a git remote without what varies between clones of the same repository: credentials, the scheme,
* the user, a trailing ".git" or slash, and the case of the host. "git@github.com:Acme/shop.git" and
* "https://token@github.com/Acme/shop" both become "github.com/Acme/shop". A local path stays a path. Null when blank.
*/
function normalizeRemote(url) {
	const raw = url?.trim();
	if (!raw) return null;
	const tidy = (p) => p.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
	const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/\/)(.+)$/.exec(raw);
	if (scp && !/^[a-zA-Z]:[\\/]/.test(raw)) return `${scp[1].toLowerCase()}/${tidy(scp[2].replace(/^\/+/, ""))}`;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) try {
		const u = new URL(raw);
		if (u.protocol === "file:") return tidy(decodeURIComponent(u.pathname)) || null;
		return `${u.hostname.toLowerCase() + (u.port ? `:${u.port}` : "")}/${tidy(decodeURIComponent(u.pathname).replace(/^\/+/, ""))}`;
	} catch {
		return tidy(raw);
	}
	return tidy(raw);
}
/** The repository's origin remote, normalized; null when it has none or isn't a repository. Waits for git. */
function readGitRemoteSync(repoPath) {
	if (!repoPath.trim()) return null;
	try {
		return normalizeRemote(execFileSync("git", [
			"config",
			"--get",
			"remote.origin.url"
		], {
			cwd: repoPath.trim(),
			encoding: "utf8",
			timeout: 5e3,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			env: {
				...process.env,
				GIT_TERMINAL_PROMPT: "0"
			}
		}));
	} catch {
		return null;
	}
}
/** The repository's origin remote, normalized; null when it has none or isn't a repository. */
async function readGitRemote(repoPath) {
	if (!repoPath.trim()) return null;
	try {
		const r = await git(repoPath.trim(), [
			"config",
			"--get",
			"remote.origin.url"
		], { allowFailure: true });
		return r.code === 0 ? normalizeRemote(r.stdout) : null;
	} catch {
		return null;
	}
}
var samePath$2 = (a, b) => !!a.trim() && !!b.trim() && path.resolve(a.trim()) === path.resolve(b.trim());
/** Whether a former project is the same repository as a project being added. */
function isSameRepository(former, repo) {
	if (former.gitRemote && repo.gitRemote) return former.gitRemote === repo.gitRemote;
	return samePath$2(former.repoPath, repo.repoPath);
}
/**
* Gives every project in `next` an id, as `next` replaces `previous`: an id it has already stays; a project that
* is the same repository as a former one gets that one's id back; any other gets a new id. Projects of `previous`
* missing from `next` become former projects. Former projects are kept from `previous`, not from `next`, whose copy
* may be stale (the interface saves settings it read earlier). Changes `next` in place; returns whether it changed.
*/
function assignProjectIds(previous, next, opts = {}) {
	const newId = opts.newId ?? randomUUID;
	const now = opts.now ?? (/* @__PURE__ */ new Date()).toISOString();
	const before = JSON.stringify({
		repos: next.repos,
		formerProjects: next.formerProjects ?? []
	});
	const seen = /* @__PURE__ */ new Set();
	for (const repo of next.repos) {
		if (repo.id && seen.has(repo.id)) repo.id = "";
		if (repo.id) seen.add(repo.id);
	}
	const former = [...previous.formerProjects ?? []];
	for (const gone of previous.repos) {
		if (!gone.id || seen.has(gone.id) || former.some((f) => f.id === gone.id)) continue;
		former.push({
			id: gone.id,
			jiraProjectKey: gone.jiraProjectKey,
			repoPath: gone.repoPath,
			gitRemote: gone.gitRemote ?? null,
			removedAt: now
		});
	}
	for (const repo of next.repos) {
		if (repo.id) continue;
		if (repo.gitRemote === void 0 && opts.remoteOf) repo.gitRemote = opts.remoteOf(repo.repoPath);
		repo.id = former.find((f) => !seen.has(f.id) && isSameRepository(f, repo))?.id ?? newId();
		seen.add(repo.id);
	}
	next.formerProjects = former.filter((f) => !seen.has(f.id));
	return JSON.stringify({
		repos: next.repos,
		formerProjects: next.formerProjects
	}) !== before;
}
/** The project with this id, or null. */
function projectById(settings, id) {
	return id && settings.repos.find((r) => r.id === id) || null;
}
/** The project whose repository is checked out at `repoPath` on this machine, or null. */
function projectAt$1(settings, repoPath) {
	return settings.repos.find((r) => samePath$2(r.repoPath, repoPath)) ?? null;
}
/**
* Reads every project's origin remote again and saves the ones that changed (a remote added or moved since). The id
* never changes with it. A project whose folder isn't there (a drive not mounted) keeps the remote it had. Run at
* start-up.
*/
async function refreshGitRemotes(store) {
	const repos = store.get().repos;
	const remotes = await Promise.all(repos.map((r) => r.repoPath.trim() && fs.existsSync(r.repoPath.trim()) ? readGitRemote(r.repoPath) : void 0));
	const changed = /* @__PURE__ */ new Map();
	repos.forEach((r, i) => {
		const remote = remotes[i];
		if (r.id && remote !== void 0 && (r.gitRemote ?? null) !== remote) changed.set(r.id, remote);
	});
	if (!changed.size) return;
	store.update((s) => {
		for (const r of s.repos) if (r.id && changed.has(r.id)) r.gitRemote = changed.get(r.id) ?? null;
	});
}
// src/shared/money.ts
/** Whether the runtime knows the code as a currency. */
function isCurrencyCode(code) {
	if (!/^[A-Z]{3}$/.test(code)) return false;
	try {
		new Intl.NumberFormat("en", {
			style: "currency",
			currency: code
		});
		return true;
	} catch {
		return false;
	}
}
/** Fills in or repairs a saved currency: an unknown code falls back to US dollars, a bad rate to 1. */
function normalizeCurrency(raw) {
	const code = typeof raw?.code === "string" ? raw.code.trim().toUpperCase() : "";
	const autoUpdate = raw?.autoUpdate !== false;
	if (!isCurrencyCode(code) || code === "USD") return {
		...DEFAULT_CURRENCY,
		autoUpdate
	};
	const rate = Number(raw?.perUsd);
	return {
		code,
		perUsd: Number.isFinite(rate) && rate > 0 ? rate : 1,
		autoUpdate
	};
}
// src/shared/ticketProject.ts
/**
* Which project each ticket source and each ticket belongs to. Used by the main process (the run manager) and the
* window (the project switcher) alike, so a ticket lands in the same project in both.
*/
function sameRepoPath(a, b) {
	const norm = (p) => p.trim().replace(/[\\/]+$/, "");
	return norm(a) === norm(b);
}
/** The project a repository path belongs to, or null when no project has that path. */
function projectAt(repos, repoPath) {
	if (!repoPath?.trim()) return null;
	return repos.find((r) => r.repoPath.trim() && sameRepoPath(r.repoPath, repoPath)) ?? null;
}
/** The project a ticket source belongs to, or null when it is in none (never assigned, or its project was removed). */
function sourceProject(source, repos) {
	return projectAt(repos, source.repoPath);
}
/** A project's ticket sources, turned on or not. With null: the sources in no project. */
function sourcesOf(settings, repoPath) {
	if (repoPath === null) return settings.sources.filter((s) => !sourceProject(s, settings.repos));
	return settings.sources.filter((s) => s.repoPath && sameRepoPath(s.repoPath, repoPath) && projectAt(settings.repos, repoPath));
}
/**
* The repository a ticket's work goes to, or null when none can be resolved: the ticket's own repository override,
* then the project its ticket source belongs to, then the project mapped to its project key (for tickets from a
* source in no project).
*/
function ticketRepoPath(ticket, settings) {
	if (ticket.repoOverride) return ticket.repoOverride;
	const source = ticket.sourceId ? settings.sources.find((s) => s.id === ticket.sourceId) : void 0;
	const owner = source ? sourceProject(source, settings.repos) : null;
	if (owner) return owner.repoPath;
	if (!ticket.projectKey) return null;
	const key = ticket.projectKey.toUpperCase();
	return settings.repos.find((r) => r.jiraProjectKey.toUpperCase() === key)?.repoPath ?? null;
}
/**
* Settings saved before ticket sources belonged to a project: each source moves into the project its old defaults
* pointed at (its default repository, then its default project key, then its Jira project filter), or into the only
* project when there is just one. A source none of these settle stays in no project, for a person to assign.
*/
function legacySourceProject(source, repos) {
	const byPath = projectAt(repos, source.defaultRepoPath);
	if (byPath) return byPath.repoPath;
	const keys = [source.defaultProjectKey, source.kind === "jira" ? source.filters?.projectKey : null].map((k) => k?.trim().toUpperCase()).filter(Boolean);
	for (const key of keys) {
		const byKey = repos.find((r) => r.repoPath.trim() && r.jiraProjectKey.toUpperCase() === key);
		if (byKey) return byKey.repoPath;
	}
	const projects = repos.filter((r) => r.repoPath.trim());
	return projects.length === 1 ? projects[0].repoPath : null;
}
// src/main/settings/coreStore.ts
var DEFAULT_SETTINGS = {
	sources: [],
	repos: [],
	pipeline: {
		model: "claude-opus-5-5",
		routerModel: "claude-haiku-5-5",
		workflowModels: {},
		effort: "high",
		workflowEfforts: {},
		globalConcurrency: 2,
		perRepoConcurrency: 1,
		maxTurnsPerNode: 60,
		maxBudgetUsdPerNode: 5,
		maxAttemptsPerNode: 5,
		autoAccept: false,
		testCommand: "npm test",
		testFileCommand: "",
		lintCommand: "npm run lint",
		ciCommand: "npm run build",
		shipCommand: "",
		shipMode: "command",
		shipDescription: "",
		shipScript: "",
		requirementsModel: "",
		surveyMaxBudgetUsd: 20,
		surveyAreaModel: "claude-sonnet-5-5",
		ticketCreatorModel: "",
		groupPlannerModel: "claude-opus-5-5",
		groupPlannerEffort: "high",
		groupTicketPlannerModel: "claude-sonnet-5-5",
		groupTicketPlannerEffort: "medium",
		groupCodeReview: true,
		codeReviewModel: "claude-opus-5-5",
		codeReviewEffort: "high",
		diagnosisModel: "",
		defaultRemote: "origin",
		mergeGate: true,
		mergeGateFixAttempts: 2,
		setupCommand: "",
		worktreeRoot: null,
		workflowsDirectory: null,
		attachmentsDirectory: null,
		judgments: structuredClone(DEFAULT_JUDGMENT_SETTINGS)
	},
	logs: structuredClone(DEFAULT_LOG_SETTINGS),
	agentAccess: structuredClone(DEFAULT_AGENT_ACCESS),
	currency: { ...DEFAULT_CURRENCY }
};
/** Where the texts erased from the project histories are kept, among the secrets. */
var HISTORY_ERASURES = "historyErasures";
/**
* JSON settings file plus an encrypted secrets file in Electron's userData directory.
* Secrets are encrypted with the OS keychain via safeStorage when available.
*/
var CoreSettingsStore = class {
	userData;
	hooks;
	settingsPath;
	secretsPath;
	settings;
	secrets = {};
	listeners = /* @__PURE__ */ new Set();
	constructor(userData = app.getPath("userData"), hooks = {}) {
		this.userData = userData;
		this.hooks = hooks;
		this.settingsPath = path.join(userData, "settings.json");
		this.secretsPath = path.join(userData, "secrets.json");
		this.settings = this.load();
		this.secrets = this.loadSecrets();
		const ided = assignProjectIds({
			repos: [],
			formerProjects: this.settings.formerProjects
		}, this.settings, { remoteOf: readGitRemoteSync });
		const boarded = this.hooks.complete?.(this.settings, this.projectsRoot) ?? false;
		if (ided || boarded) this.write();
	}
	get() {
		return structuredClone(this.settings);
	}
	/**
	* Saves the settings. With `forget`, the project with that id, removed in `next`, is not remembered as a former
	* project: adding its repository again starts a new project, with nothing carried over.
	*/
	save(next, opts = {}) {
		const merged = mergeSettings(DEFAULT_SETTINGS, next);
		assignProjectIds(this.settings, merged, { remoteOf: readGitRemoteSync });
		if (opts.forget) merged.formerProjects = (merged.formerProjects ?? []).filter((f) => f.id !== opts.forget);
		this.hooks.complete?.(merged, this.projectsRoot);
		this.settings = merged;
		this.write();
		for (const l of this.listeners) l(this.get());
		return this.get();
	}
	write() {
		fs.mkdirSync(this.userData, { recursive: true });
		fs.writeFileSync(this.settingsPath, JSON.stringify(this.settings, null, 2));
	}
	update(mutate) {
		const draft = this.get();
		mutate(draft);
		return this.save(draft);
	}
	onChange(listener) {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	/** Removes every secret whose name ends with ":<sourceId>". */
	clearSecretsFor(sourceId) {
		for (const k of Object.keys(this.secrets)) if (k.endsWith(`:${sourceId}`)) delete this.secrets[k];
		this.persistSecrets();
	}
	getSecret(name) {
		return this.secrets[name] ?? null;
	}
	/**
	* Every secret value kept, for removing them from what the history records: plain secrets whole, and from the ones
	* kept as JSON (key lists, OAuth tokens) the strings that look like credentials, not their labels or addresses.
	*/
	secretValues() {
		const out = [];
		const credential = (v) => v.length >= 16 && !/\s/.test(v) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v);
		const leaves = (v) => {
			if (typeof v === "string") {
				if (credential(v)) out.push(v);
			} else if (Array.isArray(v)) v.forEach(leaves);
			else if (v && typeof v === "object") Object.values(v).forEach(leaves);
		};
		for (const [name, value] of Object.entries(this.secrets)) {
			if (name === HISTORY_ERASURES || typeof value !== "string" || !value.trim()) continue;
			let parsed;
			try {
				parsed = JSON.parse(value);
			} catch {
				out.push(value.trim());
				continue;
			}
			if (typeof parsed === "string") out.push(parsed.trim());
			else leaves(parsed);
		}
		return out;
	}
	/**
	* Texts erased from the project histories, kept encrypted like the secrets, so that whatever is recorded later
	* has them removed too. Never shown anywhere.
	*/
	historyErasures() {
		try {
			const list = JSON.parse(this.secrets[HISTORY_ERASURES] ?? "[]");
			return Array.isArray(list) ? list.filter((v) => typeof v === "string" && v.trim() !== "") : [];
		} catch {
			return [];
		}
	}
	addHistoryErasure(text) {
		const list = this.historyErasures();
		if (!list.includes(text)) this.setSecret(HISTORY_ERASURES, JSON.stringify([...list, text]));
	}
	setSecret(name, value) {
		if (value === null) delete this.secrets[name];
		else this.secrets[name] = value;
		this.persistSecrets();
	}
	/** Kolebra's data folder, which holds everything it keeps unless a folder is set elsewhere. */
	get dataDirectory() {
		return this.userData;
	}
	get worktreeRoot() {
		return this.settings.pipeline.worktreeRoot ?? path.join(this.userData, "worktrees");
	}
	/**
	* Where agents keep their session transcripts while they run, so the next API key can carry a conversation on
	* when one key is refused. Each agent's folder is deleted when it is done; anything left is swept at start-up.
	*/
	get agentSessionsDir() {
		return path.join(this.userData, "agent-sessions");
	}
	/** Where the Requirements Elicitator Agent keeps each conversation's transcript, one folder per conversation. */
	get requirementsSessionsDir() {
		return path.join(this.userData, "requirements-sessions");
	}
	/** Where the diagnosis agent keeps each failed run's conversation, report and transcript, one folder per run. */
	get diagnosisSessionsDir() {
		return path.join(this.userData, "diagnosis-sessions");
	}
	/** Where attachments sent to the Requirements Agent are kept, one folder per project. */
	get attachmentsDirectory() {
		return this.settings.pipeline.attachmentsDirectory?.trim() || path.join(this.userData, "attachments");
	}
	/** Copies of attachments fetched from a file server, kept by address: attachments never change. */
	get attachmentCacheDir() {
		return path.join(this.userData, "attachment-cache");
	}
	/** Where the factory keeps each project's own data (its requirements): a folder per project, named by its id. */
	get projectsRoot() {
		return path.join(this.userData, "projects");
	}
	/** Where each project's history is kept: a folder per project, named by its id. */
	get historyRoot() {
		return path.join(this.userData, "history");
	}
	get workflowsDirectory() {
		return this.settings.pipeline.workflowsDirectory ?? path.join(this.userData, "workflows");
	}
	load() {
		try {
			const merged = mergeSettings(DEFAULT_SETTINGS, JSON.parse(fs.readFileSync(this.settingsPath, "utf8")));
			return this.hooks.upgrade?.(merged) ?? merged;
		} catch {
			return structuredClone(DEFAULT_SETTINGS);
		}
	}
	loadSecrets() {
		try {
			const raw = fs.readFileSync(this.secretsPath);
			const text = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString("utf8");
			return JSON.parse(text);
		} catch {
			return {};
		}
	}
	persistSecrets() {
		fs.mkdirSync(this.userData, { recursive: true });
		const text = JSON.stringify(this.secrets);
		const data = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : Buffer.from(text, "utf8");
		fs.writeFileSync(this.secretsPath, data, { mode: 384 });
	}
};
function mergeSettings(base, patch) {
	const out = structuredClone(base);
	if (!patch) return out;
	if (patch.repos) out.repos = patch.repos.map((r) => ({ ...r }));
	if (Array.isArray(patch.formerProjects)) out.formerProjects = patch.formerProjects.map((f) => ({ ...f }));
	if (patch.sources) out.sources = patch.sources.map((c) => normalizeSource(c, out.repos));
	for (const src of out.sources) {
		const owner = sourceProject(src, out.repos);
		if (owner) src.defaultProjectKey = owner.jiraProjectKey.trim().toUpperCase() || null;
	}
	if (patch.pipeline) {
		out.pipeline = {
			...out.pipeline,
			...patch.pipeline
		};
		const j = patch.pipeline.judgments ?? {};
		out.pipeline.judgments = {
			...base.pipeline.judgments,
			...j,
			kinds: {
				...base.pipeline.judgments.kinds ?? {},
				...j.kinds ?? {}
			}
		};
	}
	if (patch.logs) {
		const l = patch.logs;
		out.logs = {
			...base.logs,
			...l,
			thresholds: {
				...base.logs.thresholds,
				...l.thresholds ?? {}
			},
			redactPatterns: Array.isArray(l.redactPatterns) ? l.redactPatterns.filter((p) => typeof p === "string") : base.logs.redactPatterns,
			sources: Array.isArray(l.sources) ? l.sources.map(normalizeLogSource) : base.logs.sources
		};
	}
	if (patch.agentAccess) {
		const a = patch.agentAccess;
		const paths = (v) => Array.isArray(v) ? v.filter((p) => typeof p === "string" && p.trim() !== "") : [];
		const port = Number(a.port);
		out.agentAccess = {
			enabled: a.enabled === true,
			port: Number.isInteger(port) && port > 0 && port < 65536 ? port : base.agentAccess.port,
			repos: paths(a.repos),
			writeTicketRepos: paths(a.writeTicketRepos),
			createProjectsIn: typeof a.createProjectsIn === "string" && a.createProjectsIn.trim() ? a.createProjectsIn.trim() : null,
			addRepositoriesFrom: [...new Set(paths(a.addRepositoriesFrom).map((p) => p.trim()))]
		};
	}
	if (patch.currency) out.currency = normalizeCurrency(patch.currency);
	return out;
}
/** A new log source of a kind, with the defaults: production, warnings and up, auto-detected format. */
function newLogSource(kind, repoPath = "") {
	const base = {
		id: crypto.randomUUID(),
		name: kind === "file" ? "Log file" : kind === "command" ? "Streaming command" : "Grafana Loki",
		enabled: true,
		repoPath,
		environment: "production",
		format: "auto",
		minSeverity: "warn",
		fields: { ...DEFAULT_LOG_FIELDS },
		filter: null
	};
	switch (kind) {
		case "file": return {
			...base,
			kind,
			path: ""
		};
		case "command": return {
			...base,
			kind,
			command: "",
			cwd: null,
			restartSeconds: 10
		};
		case "loki": return {
			...base,
			kind,
			url: "",
			query: "",
			pollSeconds: 30,
			hasToken: false
		};
	}
}
/** Fills in missing fields so older or hand-edited settings files load cleanly. */
function normalizeLogSource(c) {
	const kind = c.kind === "file" || c.kind === "command" || c.kind === "loki" ? c.kind : "command";
	const d = newLogSource(kind);
	return {
		...d,
		...c,
		kind,
		id: c.id ?? d.id,
		fields: {
			...DEFAULT_LOG_FIELDS,
			...c.fields ?? {}
		}
	};
}
function newJiraSource() {
	return {
		id: crypto.randomUUID(),
		kind: "jira",
		name: "Jira",
		enabled: true,
		repoPath: null,
		defaultProjectKey: null,
		siteUrl: null,
		cloudId: null,
		filters: {
			assignee: "currentUser",
			assigneeDisplay: "Me",
			projectKey: null,
			sprintId: null,
			sprintName: null,
			jqlOverride: null
		},
		inProgressTransition: "In Progress",
		doneTransition: "In Review",
		syncStatusToJira: true,
		dependencyLinkTypes: [...DEFAULT_DEPENDENCY_LINK_TYPES]
	};
}
function newFolderSource() {
	return {
		id: crypto.randomUUID(),
		kind: "folder",
		name: "Local folder",
		enabled: true,
		repoPath: null,
		defaultProjectKey: null,
		path: "",
		extensions: [
			"json",
			"yaml",
			"yml",
			"md"
		],
		format: "auto",
		recursive: false,
		mapping: { ...DEFAULT_FIELD_MAPPING },
		columns: defaultFolderColumns()
	};
}
/** A new board: one subfolder per column. */
function defaultFolderColumns() {
	return Object.fromEntries(FOLDER_COLUMNS.map((c) => [c.column, c.folder]));
}
/**
* Folder sources saved before the board had columns read tickets from the source folder itself and moved them to
* "move on start" and "move on ship" folders. They keep their files where they are: the source folder stays To Do,
* those folders become In Progress and Done, and the other columns are added.
*/
function upgradeFolderColumns(f) {
	if (f.columns) return {
		...defaultFolderColumns(),
		...f.columns
	};
	if (!("moveOnStart" in f) && !("moveOnShip" in f)) return defaultFolderColumns();
	return {
		...defaultFolderColumns(),
		todo: null,
		inProgress: f.moveOnStart ?? null,
		done: f.moveOnShip ?? null
	};
}
/**
* Fills in missing fields so older or hand-edited settings files load cleanly. A source saved before sources
* belonged to a project moves into the project its old defaults point at (see legacySourceProject).
*/
function normalizeSource(raw, repos = []) {
	const { defaultRepoPath: _legacy, ...c } = raw;
	const repoPath = "repoPath" in raw ? raw.repoPath?.trim() || null : legacySourceProject(raw, repos);
	if (c.kind === "folder") {
		const d = newFolderSource();
		const { moveOnStart: _start, moveOnShip: _ship, ...f } = c;
		return {
			...d,
			...f,
			repoPath,
			id: f.id ?? d.id,
			mapping: {
				...DEFAULT_FIELD_MAPPING,
				...f.mapping ?? {}
			},
			extensions: f.extensions ?? d.extensions,
			columns: upgradeFolderColumns(c)
		};
	}
	const d = newJiraSource();
	const j = c;
	return {
		...d,
		...j,
		kind: "jira",
		repoPath,
		id: j.id ?? d.id,
		filters: {
			...d.filters,
			...j.filters ?? {}
		}
	};
}
// src/main/agents/keyCheck.ts
/**
* Verifies an Anthropic API key with a free, read-only models request.
* A 401 or 403 means the key is expired, revoked, or lacks access. Any other failure
* (network, rate limit, outage) leaves the key "unverified" rather than condemning it.
*/
async function checkAnthropicKey(apiKey) {
	const checkedAt = (/* @__PURE__ */ new Date()).toISOString();
	const client = new Anthropic({
		apiKey,
		maxRetries: 1,
		timeout: 15e3
	});
	try {
		await client.models.list({ limit: 1 });
		return {
			state: "valid",
			error: null,
			checkedAt
		};
	} catch (err) {
		if (err instanceof Anthropic.AuthenticationError) return {
			state: "invalid",
			error: "Anthropic rejected this key (401). It has expired, been revoked, or was never valid.",
			checkedAt
		};
		if (err instanceof Anthropic.PermissionDeniedError) return {
			state: "invalid",
			error: "This key is not permitted to use the API (403). It may be disabled or scoped to another workspace.",
			checkedAt
		};
		if (err instanceof Anthropic.RateLimitError) return {
			state: "unverified",
			error: "Rate limited while verifying the key. Re-check in a moment.",
			checkedAt
		};
		if (err instanceof Anthropic.APIConnectionError) return {
			state: "unverified",
			error: "Could not reach the Anthropic API to verify the key. Check your network and re-check.",
			checkedAt
		};
		return {
			state: "unverified",
			error: `Could not verify the key: ${err instanceof Anthropic.APIError ? `API error ${err.status}: ${err.message}` : err.message}`,
			checkedAt
		};
	}
}
/** A free, read-only request that only succeeds with a working key: each vendor's model list. */
var MODEL_LIST_REQUESTS = {
	openai: (key) => ({
		url: "https://api.openai.com/v1/models",
		headers: { Authorization: `Bearer ${key}` }
	}),
	google: (key) => ({
		url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
		headers: { "x-goog-api-key": key }
	}),
	xai: (key) => ({
		url: "https://api.x.ai/v1/models",
		headers: { Authorization: `Bearer ${key}` }
	}),
	mistral: (key) => ({
		url: "https://api.mistral.ai/v1/models",
		headers: { Authorization: `Bearer ${key}` }
	}),
	deepseek: (key) => ({
		url: "https://api.deepseek.com/models",
		headers: { Authorization: `Bearer ${key}` }
	}),
	typesafe: (key) => ({
		url: "https://api.typesafe.ai/v1/models",
		headers: { Authorization: `Bearer ${key}` }
	})
};
/** Verifies any vendor's key. The same rules as Anthropic: only an explicit rejection marks a key invalid. */
async function checkApiKey(vendor, apiKey, fetchImpl = fetch) {
	if (vendor === "anthropic") return checkAnthropicKey(apiKey);
	const checkedAt = (/* @__PURE__ */ new Date()).toISOString();
	const name = MODEL_VENDORS.find((v) => v.id === vendor)?.label ?? vendor;
	const { url, headers } = MODEL_LIST_REQUESTS[vendor](apiKey);
	let res;
	try {
		res = await fetchImpl(url, {
			headers,
			signal: AbortSignal.timeout(15e3)
		});
	} catch {
		return {
			state: "unverified",
			error: `Could not reach the ${name} API to verify the key. Check your network and re-check.`,
			checkedAt
		};
	}
	if (res.ok) return {
		state: "valid",
		error: null,
		checkedAt
	};
	const body = await res.text().catch(() => "");
	if (res.status === 401) return {
		state: "invalid",
		error: `${name} rejected this key (401). It has expired, been revoked, or was never valid.`,
		checkedAt
	};
	if (res.status === 403) return {
		state: "invalid",
		error: `This key is not permitted to use the ${name} API (403). It may be disabled or lack access.`,
		checkedAt
	};
	if (res.status === 400 && /API_KEY_INVALID|API key not valid|Incorrect API key/i.test(body)) return {
		state: "invalid",
		error: `${name} rejected this key. It has expired, been revoked, or was never valid.`,
		checkedAt
	};
	if (res.status === 429) return {
		state: "unverified",
		error: "Rate limited while verifying the key. Re-check in a moment.",
		checkedAt
	};
	return {
		state: "unverified",
		error: `Could not verify the key: ${name} API error ${res.status}.`,
		checkedAt
	};
}
// src/main/settings/apiKeys.ts
/** Whether a key is resting after hitting an account limit. */
var isLimited = (k, now = Date.now()) => Boolean(k.limitedUntil && Date.parse(k.limitedUntil) > now);
/** Where a vendor's list of keys is stored. */
var keyListSecret = (vendor) => `${vendor}ApiKeys`;
/** Where a vendor's single key and its check results were stored before a vendor could have several. */
var legacySecret = (vendor, field = "") => `${vendor}ApiKey${field}`;
var LEGACY_FIELDS = [
	"",
	"AddedAt",
	"State",
	"Error",
	"CheckedAt"
];
/** How a key is named in messages: its label, else its last four characters. */
var keyName = (k) => k.label.trim() ? `"${k.label.trim()}"` : `the key ending ${hint(k.key)}`;
var hint = (key) => `…${key.slice(-4)}`;
/**
* Every vendor's API keys, in the order agents try them, stored encrypted with the other secrets. Agents use the
* first key not known to be invalid; when a key stops working mid-use it is marked invalid and they move on to the
* next. Re-checking a key (each time Settings opens) clears that mark once the vendor accepts the key again.
* A key whose account hits a limit (rate, usage or spend) is not marked invalid: it is tried after the others until
* its limit resets, or until the engineer re-checks it.
*/
var ApiKeyRing = class {
	store;
	onChange;
	check;
	constructor(store, onChange, check = checkApiKey) {
		this.store = store;
		this.onChange = onChange;
		this.check = check;
	}
	/** A vendor's keys, in order. A key saved before vendors could have several is read as the only one. */
	keys(vendor) {
		const raw = this.store.getSecret(keyListSecret(vendor));
		if (raw) try {
			const list = JSON.parse(raw);
			return Array.isArray(list) ? list.filter((k) => k && typeof k.key === "string" && k.key) : [];
		} catch {
			return [];
		}
		const old = this.store.getSecret(legacySecret(vendor));
		if (!old) return [];
		return [{
			id: "legacy",
			key: old,
			label: "",
			addedAt: this.store.getSecret(legacySecret(vendor, "AddedAt")),
			state: this.store.getSecret(legacySecret(vendor, "State")) ?? "unchecked",
			error: this.store.getSecret(legacySecret(vendor, "Error")),
			checkedAt: this.store.getSecret(legacySecret(vendor, "CheckedAt")),
			failedInUseAt: null
		}];
	}
	/** Every vendor's keys, without the keys themselves. */
	status() {
		const status = emptySecretStatus();
		for (const { id } of MODEL_VENDORS) {
			const keys = this.keys(id);
			status[id] = {
				set: keys.length > 0,
				usable: keys.filter((k) => k.state !== "invalid").length,
				keys: keys.map(({ key, limitedUntil, limitReason, ...rest }) => {
					const limited = isLimited({
						key,
						limitedUntil,
						...rest
					});
					return {
						...rest,
						hint: hint(key),
						limitedUntil: limited ? limitedUntil : null,
						limitReason: limited ? limitReason ?? null : null
					};
				})
			};
		}
		return status;
	}
	/** Adds a key at the end of the list, unchecked. Returns its id. */
	add(vendor, key, label = "") {
		const value = key.trim();
		if (!value) throw new Error("Paste a key first.");
		const keys = this.keys(vendor);
		const same = keys.find((k) => k.key === value);
		if (same) throw new Error(`This key is already saved${same.label ? ` as "${same.label}"` : ""}.`);
		const id = randomUUID();
		keys.push({
			id,
			key: value,
			label: label.trim(),
			addedAt: (/* @__PURE__ */ new Date()).toISOString(),
			state: "unchecked",
			error: null,
			checkedAt: null,
			failedInUseAt: null
		});
		this.save(vendor, keys);
		return id;
	}
	remove(vendor, id) {
		this.save(vendor, this.keys(vendor).filter((k) => k.id !== id));
	}
	rename(vendor, id, label) {
		this.save(vendor, this.keys(vendor).map((k) => k.id === id ? {
			...k,
			label: label.trim()
		} : k));
	}
	/** Moves a key to `index`: agents try the keys in list order. */
	move(vendor, id, index) {
		const keys = this.keys(vendor);
		const from = keys.findIndex((k) => k.id === id);
		if (from < 0) throw new Error("That key is no longer saved.");
		const [k] = keys.splice(from, 1);
		keys.splice(Math.max(0, Math.min(index, keys.length)), 0, k);
		this.save(vendor, keys);
	}
	/**
	* Records that the vendor refused a key while an agent used it. A refused account is skipped until the key is
	* re-checked; a key over a limit is tried after the others until the limit resets.
	*/
	markFailed(vendor, id, key, failure) {
		const now = (/* @__PURE__ */ new Date()).toISOString();
		if (failure.kind === "limit") this.patch(vendor, id, key, {
			limitedUntil: failure.until ?? now,
			limitReason: failure.reason
		});
		else this.patch(vendor, id, key, {
			state: "invalid",
			error: failure.reason,
			checkedAt: now,
			failedInUseAt: now
		});
	}
	/**
	* Verifies one key, one vendor's keys, or every key, against the vendor's API, and records the results. With
	* `clearLimits` (the engineer asked for the check), a key that passes is no longer held back for a limit.
	*/
	async verify(vendor, id, opts = {}) {
		const vendors = vendor ? [vendor] : MODEL_VENDORS.map((v) => v.id);
		await Promise.all(vendors.flatMap((v) => this.keys(v).filter((k) => !id || k.id === id).map(async (k) => {
			const result = await this.check(v, k.key);
			if (result.state === "unverified" && k.state === "invalid") return;
			const cleared = opts.clearLimits && result.state === "valid" ? {
				limitedUntil: null,
				limitReason: null
			} : {};
			this.patch(v, k.id, k.key, {
				state: result.state,
				error: result.error,
				checkedAt: result.checkedAt,
				failedInUseAt: result.state === "valid" ? null : k.failedInUseAt,
				...cleared
			});
		})));
		return this.status();
	}
	/**
	* The keys agents draw on for one vendor: those not known to be invalid, in the engineer's order, except that keys
	* resting after a limit come last, soonest to reset first. They are still offered: with every key over a limit,
	* an agent waits on the SDK's retries rather than not running at all.
	*/
	source(vendor) {
		return {
			candidates: () => {
				const now = Date.now();
				const usable = this.keys(vendor).filter((k) => k.state !== "invalid");
				const resting = usable.filter((k) => isLimited(k, now)).sort((a, b) => Date.parse(a.limitedUntil) - Date.parse(b.limitedUntil));
				return [...usable.filter((k) => !isLimited(k, now)), ...resting].map((k) => ({
					id: k.id,
					key: k.key,
					name: keyName(k)
				}));
			},
			markFailed: (id, key, failure) => this.markFailed(vendor, id, key, failure)
		};
	}
	/** Changes one key's record, if it is still saved with the same value (it may have been removed or re-added since). */
	patch(vendor, id, key, fields) {
		const keys = this.keys(vendor);
		const at = keys.findIndex((k) => k.id === id && k.key === key);
		if (at < 0) return;
		keys[at] = {
			...keys[at],
			...fields
		};
		this.save(vendor, keys);
	}
	save(vendor, keys) {
		this.store.setSecret(keyListSecret(vendor), keys.length ? JSON.stringify(keys) : null);
		for (const f of LEGACY_FIELDS) if (this.store.getSecret(legacySecret(vendor, f)) !== null) this.store.setSecret(legacySecret(vendor, f), null);
		this.onChange?.(this.status());
	}
};
// src/main/history/context.ts
var storage = new AsyncLocalStorage();
/** The context of the work being done here; empty outside any. */
function currentHistoryContext() {
	return storage.getStore() ?? {};
}
// src/main/history/commits.ts
var listener = null;
/** Tells the history about a commit just made in `cwd` (its HEAD). Never throws. */
async function noteCommit(cwd, kind, from) {
	if (!listener) return;
	try {
		const r = await git(cwd, [
			"log",
			"-1",
			"--format=%H%x00%s"
		], { allowFailure: true });
		const branch = await git(cwd, [
			"symbolic-ref",
			"--quiet",
			"--short",
			"HEAD"
		], { allowFailure: true });
		const [sha, subject] = r.stdout.trim().split("\0");
		if (!sha) return;
		listener({
			kind,
			cwd,
			sha,
			subject: subject ?? "",
			branch: branch.code === 0 ? branch.stdout.trim() : null,
			...from ? { from } : {}
		}, currentHistoryContext());
	} catch {}
}
// src/main/sandbox/worktrees.ts
/**
* Files the factory's agents write for the run itself (the Planner's plan, the Hotfix Agent's proposal), not part
* of the code. They never stay in a finished branch, and a conflict on one is resolved by dropping it.
*/
var FACTORY_ARTIFACTS = [
	"FACTORY_PLAN.md",
	"FACTORY_HOTFIX_PROPOSAL.md",
	"FACTORY_PLAN_CONTRADICTIONS.md",
	"FACTORY_GROUP_PLAN.md"
];
/**
* The factory's own working files at the root of a checkout (plans, proposals, notes): FACTORY_*.md. They are the
* factory's, never the client's: ignored in every checkout of the repository, so no commit ever carries them.
*/
var FACTORY_FILE = /^FACTORY_[^/\\]*\.md$/;
/** The line that ignores them, in the repository's own .git/info/exclude (local to the machine, never committed). */
var FACTORY_EXCLUDE = "/FACTORY_*.md";
var FACTORY_EXCLUDE_NOTE = "# working notes, never committed";
/** The repository's .git/info/exclude, which all its worktrees share; null when it is no git repository. */
async function excludeFile(repoPath) {
	const dir = await gitCommonDir(repoPath);
	return dir ? path.join(dir, "info", "exclude") : null;
}
/** The repository's git folder, shared by all its worktrees; null when it is no git repository. */
async function gitCommonDir(repoPath) {
	const common = await git(repoPath, ["rev-parse", "--git-common-dir"], { allowFailure: true });
	return common.code === 0 ? path.resolve(repoPath, common.stdout.trim()) : null;
}
/**
* Why merging a branch failed. "failed": git refused the merge or its commit (`detail` says how). "conflict": conflicts in
* `files` were left unresolved (`detail` says why, empty when there was no resolver). The merge is aborted either way.
*/
var MergeFailure = class extends Error {
	kind;
	files;
	detail;
	constructor(kind, files, detail) {
		super(kind === "failed" ? detail : `conflicts in ${files.join(", ")}${detail ? ` (${detail})` : ""}`);
		this.kind = kind;
		this.files = files;
		this.detail = detail;
	}
};
/**
* One git worktree per run, created from the repo's default branch.
* Worktrees live under `<root>/<repo-name>/<branch-name>`.
*/
var WorktreeManager = class {
	rootProvider;
	constructor(rootProvider) {
		this.rootProvider = rootProvider;
	}
	async create(repoPath, defaultBranch, branch) {
		await assertGitRepo(repoPath);
		await this.ignoreFactoryFiles(repoPath);
		const root = this.rootProvider();
		const worktreePath = path.join(root, path.basename(repoPath), branch.replace(/[\\/]/g, "__"));
		fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
		if (fs.existsSync(worktreePath)) {
			await git(repoPath, [
				"worktree",
				"remove",
				"--force",
				worktreePath
			], { allowFailure: true });
			fs.rmSync(worktreePath, {
				recursive: true,
				force: true
			});
		}
		await git(repoPath, ["worktree", "prune"], { allowFailure: true });
		if ((await git(repoPath, [
			"show-ref",
			"--verify",
			"--quiet",
			`refs/heads/${branch}`
		], { allowFailure: true })).code === 0) await git(repoPath, [
			"worktree",
			"add",
			worktreePath,
			branch
		]);
		else {
			await assertBranchExists(repoPath, defaultBranch);
			await git(repoPath, [
				"worktree",
				"add",
				"-b",
				branch,
				worktreePath,
				defaultBranch
			]);
		}
		return {
			worktreePath,
			branch
		};
	}
	/**
	* A worktree on a new branch stacked on finished dependency branches: it starts from the first, and the others
	* are merged in. Returns the commit the branch starts from; the ticket's own work is everything after it.
	*
	* When a merge conflicts, the factory's own files (plans) are dropped, and any conflicts left are handed to
	* `resolve`, which must edit the files until no conflict remains (the Merge Agent). The merge is committed only
	* when no file is left unmerged or carries conflict markers. Without a resolver, or when it gives up, the worktree
	* and the branch are removed again and this throws. Plans the dependency branches carry are dropped too: they
	* describe other tickets.
	*/
	async createStacked(repoPath, bases, branch, defaultBranch, resolve) {
		const wt = await this.create(repoPath, bases[0], branch);
		const resolutions = [];
		const fail = async (message) => {
			await git(wt.worktreePath, ["merge", "--abort"], { allowFailure: true });
			await this.remove(repoPath, wt.worktreePath);
			await git(repoPath, [
				"branch",
				"-D",
				branch
			], { allowFailure: true });
			throw new Error(message);
		};
		const giveUp = (other, files, why) => `Could not stack on ${bases.join(" and ")}: merging ${other} into ${bases[0]} conflicts in ${files.join(", ")}${why ? ` (${why})` : ""}. Merge those branches yourself, or merge one of them into ${defaultBranch} first, then start the ticket again.`;
		for (const other of bases.slice(1)) {
			const resolver = resolve && ((files) => resolve({
				worktreePath: wt.worktreePath,
				into: bases[0],
				merged: other,
				files
			}));
			let merged;
			try {
				merged = await this.mergeBranch(wt.worktreePath, other, `Merge ${other}`, resolver);
			} catch (err) {
				if (!(err instanceof MergeFailure)) throw err;
				return fail(err.kind === "failed" ? `Could not stack on ${bases.join(" and ")}: ${err.detail}` : giveUp(other, err.files, err.detail));
			}
			if (merged.summary !== null) resolutions.push({
				merged: other,
				into: bases[0],
				files: merged.files,
				summary: merged.summary,
				commit: await this.head(wt.worktreePath)
			});
		}
		await this.dropArtifacts(wt.worktreePath, defaultBranch, "Remove working notes");
		return {
			...wt,
			baseRef: await this.head(wt.worktreePath),
			resolutions
		};
	}
	/**
	* Removes the factory's own files (plans) that `base` does not have, and commits that. They describe a run, not
	* the code: they stay out of finished branches and pull requests. Returns the files removed.
	*/
	async dropArtifacts(worktreePath, base, message) {
		const dropped = [];
		for (const file of FACTORY_ARTIFACTS) {
			if (!fs.existsSync(path.join(worktreePath, file))) continue;
			if ((await git(worktreePath, [
				"cat-file",
				"-e",
				`${base}:${file}`
			], { allowFailure: true })).code === 0) continue;
			fs.rmSync(path.join(worktreePath, file), { force: true });
			dropped.push(file);
		}
		if (dropped.length) await this.commitPaths(worktreePath, dropped, message);
		return dropped;
	}
	/**
	* Merges `other` into the worktree's HEAD with a merge commit (`message`). When it conflicts, the factory's own files
	* (plans) are dropped, and any conflicts left are handed to `resolve` (the Merge Agent), which must edit the files
	* until none remains. The merge is committed only when no file is left unmerged or carries conflict markers.
	* Returns the files that were resolved and the resolver's summary (null for a clean merge). Throws a MergeFailure,
	* with the merge aborted, when git refuses it or conflicts are left.
	*/
	async mergeBranch(worktreePath, other, message, resolve, identityArgs) {
		const abort = async (failure) => {
			await git(worktreePath, ["merge", "--abort"], { allowFailure: true });
			throw failure;
		};
		const identity = identityArgs ?? await commitIdentity(worktreePath);
		const r = await git(worktreePath, [
			...identity,
			"merge",
			"--no-ff",
			"--no-edit",
			"-m",
			message,
			other
		], { allowFailure: true });
		if (r.code === 0) {
			await noteCommit(worktreePath, "merge", other);
			return {
				files: [],
				summary: null
			};
		}
		const unmerged = await this.unmergedFiles(worktreePath);
		if (!unmerged.length) return abort(new MergeFailure("failed", [], `merging ${other} failed: ${(r.stderr || r.stdout).trim()}`));
		const artifacts = unmerged.filter((f) => FACTORY_ARTIFACTS.includes(f));
		if (artifacts.length) await git(worktreePath, [
			"rm",
			"-q",
			"-f",
			"--",
			...artifacts.map(literal)
		], { allowFailure: true });
		const conflicted = unmerged.filter((f) => !FACTORY_ARTIFACTS.includes(f));
		let summary = null;
		if (conflicted.length) {
			if (!resolve) return abort(new MergeFailure("conflict", conflicted, ""));
			let outcome;
			try {
				outcome = await resolve(conflicted);
			} catch (err) {
				return abort(new MergeFailure("conflict", conflicted, err.message));
			}
			if (!outcome.resolved) return abort(new MergeFailure("conflict", conflicted, `the Merge Agent could not resolve them: ${outcome.summary}`));
			await git(worktreePath, ["add", "-A"]);
			const left = [...await this.unmergedFiles(worktreePath), ...this.filesWithConflictMarkers(worktreePath, conflicted)];
			if (left.length) return abort(new MergeFailure("conflict", [...new Set(left)], "conflict markers are left after the Merge Agent"));
			summary = outcome.summary;
		}
		const resolvedNote = conflicted.length ? ` (conflicts in ${conflicted.join(", ")} resolved)` : "";
		const commit = await git(worktreePath, [
			...identity,
			"commit",
			"-q",
			"--no-edit",
			"-m",
			message + resolvedNote
		], { allowFailure: true });
		if (commit.code !== 0) return abort(new MergeFailure("failed", [], `committing the merge of ${other} failed: ${(commit.stderr || commit.stdout).trim()}`));
		await noteCommit(worktreePath, "merge", other);
		return {
			files: conflicted,
			summary
		};
	}
	/**
	* A throwaway copy of the repository at `commit` (no branch), named `name` under the worktree root, for work that
	* must not touch the engineer's checkout. Remove it with `remove`.
	*/
	async createScratch(repoPath, name, commit) {
		await assertGitRepo(repoPath);
		const scratch = path.join(this.rootProvider(), path.basename(repoPath), name);
		if (fs.existsSync(scratch)) await this.remove(repoPath, scratch);
		fs.mkdirSync(path.dirname(scratch), { recursive: true });
		await git(repoPath, [
			"worktree",
			"add",
			"-q",
			"--detach",
			scratch,
			commit
		]);
		return scratch;
	}
	/** Paths git still has as unmerged (conflicted) in the worktree. */
	async unmergedFiles(worktreePath) {
		const r = await git(worktreePath, [
			"diff",
			"--name-only",
			"--diff-filter=U",
			"-z"
		], { allowFailure: true });
		return [...new Set(r.stdout.split("\0").filter(Boolean))];
	}
	/** Which of `files` still hold a conflict marker line. */
	filesWithConflictMarkers(worktreePath, files) {
		return files.filter((f) => {
			const full = path.join(worktreePath, f);
			if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return false;
			return /^(<{7}|>{7})( |$)/m.test(fs.readFileSync(full, "utf8"));
		});
	}
	async remove(repoPath, worktreePath) {
		await git(repoPath, [
			"worktree",
			"remove",
			"--force",
			worktreePath
		], { allowFailure: true });
		fs.rmSync(worktreePath, {
			recursive: true,
			force: true
		});
		await git(repoPath, ["worktree", "prune"], { allowFailure: true });
	}
	/**
	* A second, throwaway copy of the repository at `commit` (no branch), next to a run's worktree, for an
	* agent that works side by side with the one in the run's worktree. Objects it commits are shared with the repo.
	*/
	async createSide(repoPath, runWorktreePath, name, commit) {
		const sidePath = `${runWorktreePath}${SIDE_SUFFIX}${name}`;
		if (fs.existsSync(sidePath)) await this.remove(repoPath, sidePath);
		await git(repoPath, [
			"worktree",
			"add",
			"-q",
			"--detach",
			sidePath,
			commit
		]);
		return sidePath;
	}
	/** Where every run's private repository lives. Agents working in a ticket's worktree may not look here. */
	privateRoot() {
		return path.join(this.rootProvider(), ".private");
	}
	/**
	* The merge gate's own checkout of a repository: a clone kept between merges (it reads the repository's objects in
	* place, so it sees every commit made there), where installed dependencies (ignored files) stay between uses.
	*/
	async openGate(repoPath) {
		const dir = this.gatePath(repoPath);
		if (!fs.existsSync(path.join(dir, ".git"))) {
			fs.rmSync(dir, {
				recursive: true,
				force: true
			});
			fs.mkdirSync(path.dirname(dir), { recursive: true });
			await git(repoPath, [
				"clone",
				"-q",
				"--shared",
				"--no-checkout",
				repoPath,
				dir
			]);
		}
		return dir;
	}
	/** Where the merge gate's checkout of a repository is kept, made or not. */
	gatePath(repoPath) {
		const id = crypto.createHash("sha256").update(path.resolve(repoPath)).digest("hex").slice(0, 8);
		return path.join(this.rootProvider(), ".gate", `${path.basename(repoPath)}-${id}`);
	}
	privatePath(runId) {
		return path.join(this.privateRoot(), runId);
	}
	/**
	* The run's private repository: a separate clone of the repo, so commits made in it (the acceptance tests)
	* never enter the repo's object store, where git commands in the ticket's worktree could find them.
	* Created on first use; it keeps installed dependencies (ignored files) between uses.
	*/
	async openPrivate(repoPath, runId) {
		const dir = this.privatePath(runId);
		if (!fs.existsSync(path.join(dir, ".git"))) {
			fs.rmSync(dir, {
				recursive: true,
				force: true
			});
			fs.mkdirSync(path.dirname(dir), { recursive: true });
			await git(repoPath, [
				"clone",
				"-q",
				"--shared",
				"--no-checkout",
				repoPath,
				dir
			]);
		}
		return dir;
	}
	removePrivate(runId) {
		fs.rmSync(this.privatePath(runId), {
			recursive: true,
			force: true
		});
	}
	/** Brings the ticket branch's latest commits into the private repository (main repo -> private, never back). */
	async fetchBranch(privateDir, repoPath, branch) {
		await git(privateDir, [
			"fetch",
			"-q",
			"--no-tags",
			repoPath,
			`+refs/heads/${branch}:refs/factory/branch`
		]);
	}
	/** Checks out `commit` (detached), dropping tracked changes and untracked files but keeping ignored ones such as dependencies. */
	async checkoutClean(dir, commit) {
		await git(dir, [
			"checkout",
			"-q",
			"-f",
			"--detach",
			commit
		]);
		await git(dir, [
			"clean",
			"-q",
			"-f",
			"-d"
		]);
	}
	/** Writes `files` as they are in `commit` into the working tree (files `commit` lacks are skipped). Returns those written. */
	async overlay(dir, commit, files) {
		const present = await this.filesIn(dir, commit, files);
		if (present.length) await git(dir, [
			"checkout",
			commit,
			"--",
			...present.map(literal)
		]);
		return present;
	}
	/** The subset of `files` that exist in `commit`. */
	async filesIn(dir, commit, files) {
		const present = [];
		for (const f of files) if ((await git(dir, [
			"cat-file",
			"-e",
			`${commit}:${f}`
		], { allowFailure: true })).code === 0) present.push(f);
		return present;
	}
	/** The subset of `files` whose content (or mode, or existence) differs between two commits. */
	async differingFiles(dir, from, to, files) {
		if (!files.length) return [];
		const out = await git(dir, [
			"diff",
			"--name-only",
			"--no-renames",
			from,
			to,
			"--",
			...files.map(literal)
		]);
		const changed = new Set(out.stdout.split("\n").map((l) => l.trim()).filter(Boolean));
		return files.filter((f) => changed.has(f));
	}
	/** Files at the top level of `commit` whose names match `pattern`. */
	async rootFiles(dir, commit, pattern) {
		return (await git(dir, [
			"ls-tree",
			"--name-only",
			"-z",
			commit
		])).stdout.split("\0").filter((f) => f && pattern.test(f));
	}
	/** Where the ticket branch started from the default branch: the code before any of the ticket's work. */
	async forkPoint(worktreePath, defaultBranch) {
		const base = await git(worktreePath, [
			"merge-base",
			"HEAD",
			defaultBranch
		], { allowFailure: true });
		return base.code === 0 && base.stdout.trim() ? base.stdout.trim() : this.head(worktreePath);
	}
	/**
	* Copies `files` from `commit` in another repository (the private one) into this worktree, uncommitted. Only the
	* files cross: the private repository's commits, which carry the plan, never enter the repository's object store.
	*/
	async importFiles(worktreePath, fromDir, commit, files) {
		const present = await this.filesIn(fromDir, commit, files);
		if (present.length) await git(fromDir, [
			"--work-tree",
			path.resolve(worktreePath),
			"checkout",
			commit,
			"--",
			...present.map(literal)
		]);
		return present;
	}
	/** Per-file diffs of `paths` between two commits of a repository. */
	async diffCommits(dir, from, to, paths) {
		if (!paths.length) return [];
		const range = [
			from,
			to,
			"--",
			...paths.map(literal)
		];
		const [numstat, nameStatus, diff] = await Promise.all([
			git(dir, [
				"diff",
				"--numstat",
				"--no-renames",
				...range
			], { allowFailure: true }),
			git(dir, [
				"diff",
				"--name-status",
				"--no-renames",
				...range
			], { allowFailure: true }),
			git(dir, [
				"diff",
				"--no-renames",
				...range
			], { allowFailure: true })
		]);
		return splitDiffByFile(diff.stdout, numstat.stdout, nameStatus.stdout);
	}
	/** Per-file diffs of everything that changed between two commits, the factory's own files (plans) left out. */
	async diffRange(dir, from, to) {
		const paths = (await git(dir, [
			"diff",
			"--name-only",
			"--no-renames",
			from,
			to
		], { allowFailure: true })).stdout.split("\n").map((l) => l.trim()).filter((p) => p && !FACTORY_ARTIFACTS.includes(p));
		return this.diffCommits(dir, from, to, paths);
	}
	/** Removes every side copy of a run's worktree, e.g. ones left behind when the app stopped mid-run. */
	async removeSides(repoPath, runWorktreePath) {
		const dir = path.dirname(runWorktreePath);
		const prefix = path.basename(runWorktreePath) + SIDE_SUFFIX;
		const sides = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith(prefix)).map((f) => path.join(dir, f)) : [];
		for (const side of sides) await this.remove(repoPath, side);
		return sides;
	}
	/**
	* Lists the factory's working files in the repository's .git/info/exclude, which every worktree of it shares, so
	* that they are never committed, whatever commits them. The file is local: it is never committed or pushed.
	*/
	async ignoreFactoryFiles(repoPath) {
		const file = await excludeFile(repoPath);
		if (!file) return;
		const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
		if (current.split("\n").some((l) => l.trim() === FACTORY_EXCLUDE)) return;
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}${FACTORY_EXCLUDE_NOTE}\n${FACTORY_EXCLUDE}\n`);
	}
	/** Takes the line `ignoreFactoryFiles` added out of the repository's .git/info/exclude again. True when it was there. */
	async unignoreFactoryFiles(repoPath) {
		const file = await excludeFile(repoPath);
		if (!file || !fs.existsSync(file)) return false;
		const lines = fs.readFileSync(file, "utf8").split("\n");
		const kept = lines.filter((l, i) => l.trim() !== FACTORY_EXCLUDE && !(l.trim() === FACTORY_EXCLUDE_NOTE && lines[i + 1]?.trim() === FACTORY_EXCLUDE));
		if (kept.length === lines.length) return false;
		fs.writeFileSync(file, kept.join("\n"));
		return true;
	}
	/** Has git forget the worktrees whose folders are gone, so the repository holds no trace of Kolebra's sandboxes. */
	async pruneWorktrees(repoPath) {
		await git(repoPath, ["worktree", "prune"], { allowFailure: true });
	}
	/** Copies the factory's working files at the root of `from` into `to`. Returns their names. */
	copyFactoryFiles(from, to) {
		const names = fs.existsSync(from) ? fs.readdirSync(from).filter((f) => FACTORY_FILE.test(f) && fs.statSync(path.join(from, f)).isFile()) : [];
		for (const f of names) fs.copyFileSync(path.join(from, f), path.join(to, f));
		return names;
	}
	/** Removes the factory's working files at the root of a checkout (they are never committed, so a reset leaves them). */
	removeFactoryFiles(worktreePath) {
		const names = fs.existsSync(worktreePath) ? fs.readdirSync(worktreePath).filter((f) => FACTORY_FILE.test(f)) : [];
		for (const f of names) fs.rmSync(path.join(worktreePath, f), { force: true });
		return names;
	}
	/** Commits only `paths` (additions, edits and deletions), leaving other changes uncommitted. Returns true when a commit was made. */
	async commitPaths(worktreePath, paths, message) {
		if (!paths.length) return false;
		const tokens = (await git(worktreePath, [
			"status",
			"--porcelain",
			"-z",
			"--untracked-files=all",
			"--",
			...paths.map(literal)
		])).stdout.split("\0").filter(Boolean);
		const changed = [];
		for (let i = 0; i < tokens.length; i++) {
			const code = tokens[i].slice(0, 2);
			changed.push(tokens[i].slice(3));
			if (/[RC]/.test(code)) changed.push(tokens[++i]);
		}
		if (!changed.length) return false;
		await git(worktreePath, [
			"add",
			"-A",
			"--",
			...changed.map(literal)
		]);
		await git(worktreePath, [
			...await commitIdentity(worktreePath),
			"commit",
			"-q",
			"-m",
			message,
			"--",
			...changed.map(literal)
		]);
		await noteCommit(worktreePath, "commit");
		return true;
	}
	/** Commits everything in the worktree if there is anything to commit. Returns true when a commit was made. */
	async commitAll(worktreePath, message) {
		await git(worktreePath, ["add", "-A"]);
		if (!(await git(worktreePath, ["status", "--porcelain"])).stdout.trim()) return false;
		await git(worktreePath, [
			...await commitIdentity(worktreePath),
			"commit",
			"-q",
			"-m",
			message
		]);
		await noteCommit(worktreePath, "commit");
		return true;
	}
	/** Everything changed in the worktree and not committed, new files included, as one diff and the files it touches. */
	async uncommitted(worktreePath) {
		await git(worktreePath, ["add", "-A"]);
		const [diff, names] = await Promise.all([git(worktreePath, [
			"diff",
			"--cached",
			"--no-renames",
			"--no-color"
		]), git(worktreePath, [
			"diff",
			"--cached",
			"--no-renames",
			"--name-only"
		])]);
		return {
			diff: diff.stdout,
			files: names.stdout.split("\n").map((l) => l.trim()).filter(Boolean)
		};
	}
	/** Moves the worktree's branch back to `commit`, dropping later commits and changes but keeping ignored files such as dependencies. */
	async resetHard(worktreePath, commit) {
		await git(worktreePath, [
			"reset",
			"-q",
			"--hard",
			commit
		]);
		await git(worktreePath, [
			"clean",
			"-q",
			"-f",
			"-d"
		]);
	}
	/** Points a branch no worktree has checked out at `commit`. */
	async moveBranch(repoPath, branch, commit) {
		await git(repoPath, [
			"branch",
			"-f",
			branch,
			commit
		]);
	}
	/** The commit the worktree is on. */
	async head(worktreePath) {
		return (await git(worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
	}
	/** Files that differ between a commit and HEAD, renames listed as a deletion and an addition. */
	async changedFiles(worktreePath, from) {
		return (await git(worktreePath, [
			"diff",
			"--name-only",
			"--no-renames",
			from,
			"HEAD"
		])).stdout.split("\n").map((l) => l.trim()).filter(Boolean);
	}
	/**
	* Puts `files` back exactly as they are in `commit`, in the working tree and the index, without committing.
	* A file that `commit` does not have is removed. Catches edits, deletions, renames, mode changes, a file
	* replaced by a directory, and a file dropped from the index. Returns the files it put back.
	*/
	async restoreFiles(worktreePath, commit, files) {
		if (!files.length) return [];
		const inCommit = /* @__PURE__ */ new Set();
		for (const f of files) if ((await git(worktreePath, [
			"cat-file",
			"-e",
			`${commit}:${f}`
		], { allowFailure: true })).code === 0) inCommit.add(f);
		const diff = await git(worktreePath, [
			"diff",
			"--name-only",
			"-z",
			"--no-renames",
			commit,
			"--",
			...files.map(literal)
		]);
		const differs = new Set(diff.stdout.split("\0").filter(Boolean));
		const changed = files.filter((f) => differs.has(f) || [...differs].some((d) => d.startsWith(`${f}/`)) || !inCommit.has(f) && pathExists(path.join(worktreePath, f)));
		if (!changed.length) return [];
		await git(worktreePath, [
			"rm",
			"-r",
			"-q",
			"-f",
			"--cached",
			"--ignore-unmatch",
			"--",
			...changed.map(literal)
		]);
		for (const f of changed) fs.rmSync(path.join(worktreePath, f), {
			recursive: true,
			force: true
		});
		const restore = changed.filter((f) => inCommit.has(f));
		if (restore.length) await git(worktreePath, [
			"checkout",
			commit,
			"--",
			...restore.map(literal)
		]);
		return changed.sort();
	}
	/** Per-file diffs of the worktree's branch against the default branch, plus the stat summary. */
	async diffAgainst(worktreePath, defaultBranch) {
		const base = await git(worktreePath, [
			"merge-base",
			defaultBranch,
			"HEAD"
		], { allowFailure: true });
		const range = `${base.code === 0 ? base.stdout.trim() : defaultBranch}...HEAD`;
		const [stat, numstat, nameStatus, diff] = await Promise.all([
			git(worktreePath, [
				"diff",
				"--stat",
				range
			], { allowFailure: true }),
			git(worktreePath, [
				"diff",
				"--numstat",
				"-M",
				range
			], { allowFailure: true }),
			git(worktreePath, [
				"diff",
				"--name-status",
				"-M",
				range
			], { allowFailure: true }),
			git(worktreePath, [
				"diff",
				"-M",
				range
			], { allowFailure: true })
		]);
		return {
			files: splitDiffByFile(diff.stdout, numstat.stdout, nameStatus.stdout),
			stat: stat.stdout
		};
	}
};
var PER_FILE_CAP = 12e4;
/** Splits a unified diff into per-file entries, enriched with numstat and name-status data. */
function splitDiffByFile(diffText, numstat, nameStatus) {
	const counts = /* @__PURE__ */ new Map();
	for (const line of numstat.split("\n")) {
		const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
		if (!m) continue;
		const path = renameTarget(m[3]);
		counts.set(path, {
			additions: m[1] === "-" ? 0 : Number(m[1]),
			deletions: m[2] === "-" ? 0 : Number(m[2])
		});
	}
	const statuses = /* @__PURE__ */ new Map();
	for (const line of nameStatus.split("\n")) {
		const parts = line.split("	");
		if (parts.length < 2) continue;
		const code = parts[0][0];
		if (code === "R" || code === "C") statuses.set(parts[2], {
			status: "renamed",
			oldPath: parts[1]
		});
		else statuses.set(parts[1], {
			status: code === "A" ? "added" : code === "D" ? "deleted" : "modified",
			oldPath: null
		});
	}
	const files = [];
	const chunks = diffText.split(/^(?=diff --git )/m).filter((c) => c.startsWith("diff --git "));
	for (const chunk of chunks) {
		const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
		if (!header) continue;
		const path = header[2];
		const st = statuses.get(path) ?? {
			status: "modified",
			oldPath: null
		};
		const c = counts.get(path) ?? {
			additions: 0,
			deletions: 0
		};
		const binary = /^Binary files .* differ$/m.test(chunk) || /^GIT binary patch$/m.test(chunk);
		const truncated = chunk.length > PER_FILE_CAP;
		files.push({
			path,
			oldPath: st.oldPath,
			status: binary ? "binary" : st.status,
			additions: c.additions,
			deletions: c.deletions,
			diff: truncated ? chunk.slice(0, PER_FILE_CAP) + "\n... (diff truncated)" : chunk,
			truncated
		});
	}
	for (const [path, c] of counts) if (!files.some((f) => f.path === path)) {
		const st = statuses.get(path) ?? {
			status: "modified",
			oldPath: null
		};
		files.push({
			path,
			oldPath: st.oldPath,
			status: st.status,
			additions: c.additions,
			deletions: c.deletions,
			diff: "",
			truncated: false
		});
	}
	return files.sort((a, b) => a.path.localeCompare(b.path));
}
function renameTarget(numstatPath) {
	const braces = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(numstatPath);
	if (braces) return `${braces[1]}${braces[3]}${braces[4]}`.replace(/\/\//g, "/");
	const arrow = /^(.*) => (.*)$/.exec(numstatPath);
	return arrow ? arrow[2] : numstatPath;
}
/**
* The git identity for a commit Kolebra makes in a repository: the engineer's own, as git is set up for the
* repository; where it is set up with none, the engineer's name on this computer. Never Kolebra's: the commits
* belong to the application, and stay in its history after everything Kolebra keeps about it is deleted.
*/
async function commitIdentity(dir) {
	const [email, name] = await Promise.all([git(dir, ["config", "user.email"], { allowFailure: true }), git(dir, ["config", "user.name"], { allowFailure: true })]);
	if (email.stdout.trim() && name.stdout.trim()) return [];
	const user = computerUser();
	return [
		"-c",
		`user.name=${name.stdout.trim() || user}`,
		"-c",
		`user.email=${email.stdout.trim() || `${user}@localhost`}`
	];
}
function computerUser() {
	try {
		return os.userInfo().username || "engineer";
	} catch {
		return "engineer";
	}
}
var SIDE_SUFFIX = ".side-";
/** A pathspec that matches exactly this path, with no glob or magic characters. */
var literal = (f) => `:(literal)${f}`;
function pathExists(p) {
	try {
		fs.lstatSync(p);
		return true;
	} catch {
		return false;
	}
}
/** The repository's local branches, sorted. */
async function localBranches(repoPath) {
	const r = await git(repoPath, [
		"for-each-ref",
		"--format=%(refname:short)",
		"refs/heads"
	], { allowFailure: true });
	return r.code === 0 ? r.stdout.split("\n").map((b) => b.trim()).filter(Boolean).sort() : [];
}
/** Throws, naming the branches the repository does have, when `branch` is not one it can start work from. */
async function assertBranchExists(repoPath, branch) {
	if ((await git(repoPath, [
		"rev-parse",
		"--verify",
		"--quiet",
		`${branch}^{commit}`
	], { allowFailure: true })).code === 0) return;
	const branches = await localBranches(repoPath);
	throw new Error(`The project's default branch "${branch}" does not exist in ${repoPath}${branches.length ? `; its branches are ${branches.map((b) => `"${b}"`).join(", ")}` : ""}. Set the default branch on the Projects page.`);
}
async function assertGitRepo(repoPath) {
	if (!fs.existsSync(repoPath)) throw new Error(`Repository path does not exist: ${repoPath}`);
	const r = await git(repoPath, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
	if (r.code !== 0 || r.stdout.trim() !== "true") throw new Error(`Not a git repository: ${repoPath}`);
}
/** The prefixes Kolebra's branches were named with before they were named as an engineer would. */
var OLD_BRANCH_PREFIXES = ["kolebra/", "factory/"];
// src/main/requirements/questions.ts
/** The name the agent's question tools are served under: they reach it as mcp__questions__<tool>. */
var QUESTIONS_SERVER = "questions";
var QUESTION_TOOLS = [
	"ask_questions",
	"record_answers",
	"drop_questions"
].map((t) => `mcp__${QUESTIONS_SERVER}__${t}`);
/**
* A conversation's questions, kept by Kolebra rather than by the agent's reply text: the agent asks them through a
* tool, Kolebra numbers them in order once and for all, and they are answered or dropped in place. So a question
* keeps its number whatever else is said, and the engineer sees every one, open or settled, in one list.
*/
var QuestionBook = class {
	db;
	bus;
	constructor(db, bus) {
		this.db = db;
		this.bus = bus;
	}
	list(conversationId) {
		return this.db.listRequirementsQuestions(conversationId);
	}
	get(conversationId, number) {
		return this.list(conversationId).find((q) => q.number === number) ?? null;
	}
	/** Adds questions at the end of the list; returns them with the numbers they were given. */
	ask(conversationId, items, messageId) {
		let next = this.list(conversationId).reduce((n, q) => Math.max(n, q.number), 0) + 1;
		const now = (/* @__PURE__ */ new Date()).toISOString();
		const added = [];
		for (const item of items) {
			const text = item.text.trim();
			if (!text) continue;
			const ids = (list) => [...new Set((list ?? []).map((r) => r.trim()).filter(Boolean))];
			const readyIds = ids(item.readyIds);
			const q = {
				conversationId,
				number: next++,
				text,
				requirementIds: ids([...item.requirementIds ?? [], ...readyIds]),
				recommendation: item.recommendation?.trim() || null,
				readyIds,
				status: "open",
				answer: null,
				answeredBy: null,
				messageId,
				createdAt: now,
				updatedAt: now
			};
			this.db.upsertRequirementsQuestion(q);
			added.push(q);
		}
		if (added.length) this.changed(conversationId);
		return added;
	}
	/** Settles a question with its answer; a settled one may be answered again, and the newer answer wins. */
	answer(conversationId, number, answer, by) {
		return this.settle(conversationId, number, "answered", answer, by);
	}
	/** Marks a question as no longer needed (its requirement was dropped, or another answer made it moot). */
	drop(conversationId, number, reason) {
		return this.settle(conversationId, number, "dropped", reason, "agent");
	}
	settle(conversationId, number, status, text, by) {
		const q = this.get(conversationId, number);
		if (!q) throw new Error(`There is no question ${number} in this conversation.`);
		const next = {
			...q,
			status,
			answer: text.trim() || null,
			answeredBy: by,
			updatedAt: (/* @__PURE__ */ new Date()).toISOString()
		};
		this.db.upsertRequirementsQuestion(next);
		this.changed(conversationId);
		return next;
	}
	changed(conversationId) {
		this.bus.emit({
			kind: "requirements.questions",
			conversationId,
			questions: this.list(conversationId)
		});
	}
};
/**
* What the engineer's message says to the agent when it is about one question: the question quoted, so the agent
* (and anyone reading the conversation later) knows which one, and what kind of message it is.
*/
function questionMessage(q, ref, text) {
	const quoted = `Question ${q.number}${q.requirementIds.length ? ` (${q.requirementIds.join(", ")})` : ""}: "${q.text}"`;
	return ref.kind === "answer" ? `Answer to ${quoted}\n\n${text.trim()}` : `A question about ${quoted}\n\n${text.trim()}\n\n(Explain; question ${q.number} stays open until I answer it.)`;
}
/**
* The engineer's replies to several questions as one message: each quoted as questionMessage does, in question order.
* Throws when a reply names no question of the conversation, is blank, or a question has two replies.
*/
function questionRepliesMessage(questions, replies) {
	if (!replies.length) throw new Error("Write an answer first.");
	const seen = /* @__PURE__ */ new Set();
	const parts = [];
	for (const reply of [...replies].sort((a, b) => a.number - b.number)) {
		const q = questions.find((x) => x.number === reply.number);
		if (!q) throw new Error(`There is no question ${reply.number} in this conversation.`);
		if (seen.has(reply.number)) throw new Error(`Question ${reply.number} has two replies: send one.`);
		seen.add(reply.number);
		if (!reply.text.trim()) throw new Error(reply.kind === "answer" ? `Write the answer to question ${reply.number} first.` : `Write what you want to know about question ${reply.number} first.`);
		parts.push(questionMessage(q, reply, reply.text));
	}
	return parts.join("\n\n");
}
/**
* Said to the agent when the conversation had replies before Kolebra kept its questions: the list starts empty, so
* the agent fills it in from those replies first.
*/
var BACKFILL_QUESTIONS = `This conversation's earlier replies asked questions before Kolebra kept a list of them, so the list is empty.
Before anything else this turn, fill it in: put every question your earlier replies asked through ask_questions, in
the order they were asked, as they were worded (one call, numbered from 1), then record_answers for each one the
engineer has answered since, and drop_questions for any no longer needed. This is the one time you may ask questions
again that were asked before. Do not list them in your reply: say in one line that the questions list is filled in,
and refer to them by their new numbers from now on.`;
/**
* The questions in the agent's context for a turn: the open ones in full, and how many are settled. With
* `backfill`, the earlier replies' questions are still to be put in the list.
*/
function questionsContext(questions, backfill = false, answered = false) {
	if (backfill && !questions.length) return [BACKFILL_QUESTIONS];
	const open = questions.filter((q) => q.status === "open");
	const settled = questions.length - open.length;
	const next = questions.reduce((n, q) => Math.max(n, q.number), 0) + 1;
	const lines = [`Questions asked in this conversation: ${questions.length} (${open.length} open, ${settled} answered or dropped). The next new question is number ${next}.`];
	if (open.length) {
		lines.push("Open questions:");
		for (const q of open) lines.push(`- ${q.number}.${q.requirementIds.length ? ` [${q.requirementIds.join(", ")}]` : ""} ${q.text}${q.recommendation ? ` (you recommended: ${q.recommendation})` : ""}${q.readyIds.length ? ` (on a yes you mark ready: ${q.readyIds.join(", ")})` : ""}`);
	}
	const done = answered ? questions.filter((q) => q.status !== "open") : [];
	if (done.length) {
		lines.push("Answered and dropped questions:");
		for (const q of done) {
			const how = q.status === "dropped" ? "dropped" : `answered${q.answeredBy === "agent" ? " (recorded by you)" : ""}: ${(q.answer ?? "").trim() || "(no answer text)"}`;
			lines.push(`- ${q.number}.${q.requirementIds.length ? ` [${q.requirementIds.join(", ")}]` : ""} ${q.text} — ${how}`);
		}
	}
	return lines;
}
var result = (text, isError = false) => ({
	content: [{
		type: "text",
		text
	}],
	...isError ? { isError: true } : {}
});
/**
* The agent's question tools for one turn of a conversation: ask (Kolebra numbers the questions), record answers
* the engineer gave in the conversation, and drop questions that are no longer needed. Made fresh for each attempt,
* since a server instance connects to one session.
*/
function questionsServer(book, conversationId, messageId) {
	return createSdkMcpServer({
		name: QUESTIONS_SERVER,
		alwaysLoad: true,
		tools: [...questionTools(book, conversationId, messageId)]
	});
}
/** The question tools' definitions, which questionsServer serves. */
function questionTools(book, conversationId, messageId) {
	const describe = (q) => `${q.number}. ${q.text}`;
	return [
		tool("ask_questions", "Adds new questions for the engineer to the end of this conversation's question list. Kolebra numbers them, continuing from the last question asked; the numbers never change. Returns each question with its number: use those numbers in your reply. Never ask again a question that is still open: refer to it by its number.", { questions: z.array(z.object({
			text: z.string().describe("The question, standing on its own."),
			requirement_ids: z.array(z.string()).optional().describe("The requirements its answer settles, for example [\"REQ-004\"]."),
			recommendation: z.string().optional().describe("What you would pick, when you have a view, worded as the answer itself so it reads as a decision (for example \"SQLite, in one file beside the app: one user, no server\"). For a question in several parts, recommend for each part, labelled as in the question. The engineer can accept it in one click, and then it is the answer. Leave it out of text, and leave it out when you have no view."),
			ready_if_confirmed: z.array(z.string()).optional().describe("When the question asks whether requirements are right so you can mark them ready: exactly the ones you mark ready on a yes, for example [\"REQ-045\"] (not the ones it only mentions). The engineer can confirm in one click.")
		})).min(1) }, async (args) => {
			const added = book.ask(conversationId, args.questions.map((q) => ({
				text: q.text,
				requirementIds: q.requirement_ids,
				recommendation: q.recommendation,
				readyIds: q.ready_if_confirmed
			})), messageId);
			return result(added.length ? `Asked:\n${added.map(describe).join("\n")}` : "No questions given.");
		}),
		tool("record_answers", "Marks questions as answered, with what the engineer said in this conversation, in a sentence or two of their meaning. Use it whenever the engineer answers a question in their message, by number or not.", { answers: z.array(z.object({
			number: z.number().int(),
			answer: z.string()
		})).min(1) }, async (args) => {
			const lines = [];
			let recorded = 0;
			for (const a of args.answers) try {
				lines.push(`Answered ${describe(book.answer(conversationId, a.number, a.answer, "agent"))}`);
				recorded++;
			} catch (err) {
				lines.push(err.message);
			}
			return result(lines.join("\n"), recorded === 0);
		}),
		tool("drop_questions", "Marks open questions as no longer needed, with why: the requirement they were about was dropped, or another answer settled them. Their numbers stay taken.", { questions: z.array(z.object({
			number: z.number().int(),
			reason: z.string()
		})).min(1) }, async (args) => {
			const lines = [];
			for (const d of args.questions) try {
				lines.push(`Dropped ${describe(book.drop(conversationId, d.number, d.reason))}`);
			} catch (err) {
				lines.push(err.message);
			}
			return result(lines.join("\n"));
		})
	];
}
// src/shared/testTickets.ts
/** A requirement's tests field in words, for the pages that show it. */
function testsLabel(tests) {
	return tests === "not-needed" ? "not needed (Kolebra checks the project's commands)" : tests ?? "unknown";
}
// src/main/sources/mapping.ts
/** Splits optional YAML front matter from a markdown document. */
function splitFrontMatter(text) {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	if (!m) return {
		data: {},
		body: text
	};
	const data = parse(m[1]) ?? {};
	return {
		data: typeof data === "object" && data !== null ? data : {},
		body: m[2]
	};
}
function asString(v) {
	if (v === void 0 || v === null) return null;
	if (typeof v === "string") return v;
	if (typeof v === "number" || typeof v === "boolean") return String(v);
	if (typeof v === "object") {
		const r = v;
		const named = r.name ?? r.displayName ?? r.value ?? r.key ?? r.id;
		if (named !== void 0) return String(named);
		return JSON.stringify(v);
	}
	return String(v);
}
function asStringList(v) {
	if (v === void 0 || v === null) return [];
	if (Array.isArray(v)) return v.map((x) => asString(x)).filter((x) => Boolean(x && x.trim()));
	if (typeof v === "string") return v.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
	const s = asString(v);
	return s ? [s] : [];
}
// src/main/requirements/docs.ts
/**
* A project's requirements: one Markdown file per requirement, with YAML front matter (id, title, status, type,
* priority, depends_on) and the requirement itself as the body, in the project's requirements folder in the
* factory's own data (see ./location), never in the repository. The Requirements Elicitator Agent writes the files;
* the factory reads them for the Requirements page and the Ticket Creator Agent, and keeps the folder's index
* (README.md) up to date.
*/
/** The folder's index file, which the factory writes; never a requirement. */
var INDEX_FILE = "README.md";
/** Parses one requirement file. `file` is its name in the requirements folder. */
function parseRequirementFile(file, text) {
	let data;
	let body;
	try {
		({data, body} = splitFrontMatter(text));
	} catch (err) {
		return {
			doc: null,
			problem: `${file}: front matter is not valid YAML (${err.message})`
		};
	}
	const stem = path.basename(file, path.extname(file));
	const fromName = /^([A-Z][A-Z0-9]*-\d+)/i.exec(stem)?.[1]?.toUpperCase() ?? null;
	const id = asString(data.id)?.trim().toUpperCase() || fromName;
	if (!id) return {
		doc: null,
		problem: `${file}: no id in its front matter, and the file name does not start with one (such as REQ-001)`
	};
	const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
	const title = asString(data.title)?.trim() || heading || stem;
	const rawStatus = (asString(data.status) ?? "draft").trim().toLowerCase();
	const status = rawStatus === "ready" || rawStatus === "implemented" ? rawStatus : "draft";
	const problem = rawStatus && ![
		"ready",
		"draft",
		"implemented"
	].includes(rawStatus) ? `${file}: status "${rawStatus}" is not draft, ready or implemented; read as draft` : null;
	const rawTests = (asString(data.tests) ?? "").trim().toLowerCase();
	const tests = rawTests === "none" || rawTests === "partial" || rawTests === "covered" || rawTests === "not-needed" ? rawTests : null;
	const dependsOn = [...new Set(asStringList(data.depends_on ?? data.dependsOn).map((d) => d.trim().toUpperCase()).filter((d) => d && d !== id))];
	return {
		doc: {
			id,
			title: title.slice(0, 300),
			status,
			type: asString(data.type)?.trim() || null,
			priority: asString(data.priority)?.trim() || null,
			dependsOn,
			tests,
			file,
			body: body.trim(),
			hash: contentHash(text)
		},
		problem
	};
}
/** A short, stable hash of a requirement file's content. */
function contentHash(text) {
	return crypto.createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex").slice(0, 16);
}
/** Every requirement file in a requirements folder, in id order. A missing folder is no problem: no requirements yet. */
function readRequirements(dir) {
	const requirements = [];
	const problems = [];
	if (!fs.existsSync(dir)) return {
		requirements,
		problems
	};
	if (!fs.statSync(dir).isDirectory()) return {
		requirements,
		problems: [`${dir} is not a folder`]
	};
	const seen = /* @__PURE__ */ new Map();
	for (const name of fs.readdirSync(dir).sort()) {
		if (name.startsWith(".") || name === "README.md" || !/\.(md|markdown)$/i.test(name)) continue;
		const full = path.join(dir, name);
		if (!fs.statSync(full).isFile()) continue;
		const rel = name;
		const { doc, problem } = parseRequirementFile(rel, fs.readFileSync(full, "utf8"));
		if (problem) problems.push(problem);
		if (!doc) continue;
		const other = seen.get(doc.id);
		if (other) {
			problems.push(`${rel} and ${other} both have the id ${doc.id}; only ${other} is read`);
			continue;
		}
		seen.set(doc.id, rel);
		requirements.push(doc);
	}
	requirements.sort((a, b) => a.id.localeCompare(b.id, void 0, {
		numeric: true,
		sensitivity: "base"
	}));
	return {
		requirements,
		problems
	};
}
/** The next free id in the REQ-001 series, for the agent's instructions. */
function nextRequirementId(docs) {
	const n = Math.max(0, ...docs.map((d) => Number(/^REQ-(\d+)$/i.exec(d.id)?.[1] ?? 0)));
	return `REQ-${String(n + 1).padStart(3, "0")}`;
}
/** The folder's index: every requirement with its status and dependencies, as a Markdown table. */
function buildIndex(docs) {
	const lines = [
		"# Requirements",
		"",
		"One file per requirement, written with the Requirements Elicitator Agent. Each file has YAML front matter",
		"(`id`, `title`, `status`, `type`, `priority`, `depends_on`) and the requirement itself: description, acceptance criteria, notes.",
		"`status: ready` means the requirement is concrete enough to become a ticket; `draft` means it is still being worked out;",
		"`implemented` means it describes what the code does already, and never becomes a ticket for code; its `tests` field",
		"(`none`, `partial`, `covered`) says how far the repository's tests prove it, and Kolebra writes test tickets for the rest.",
		"",
		"This index is written from the files: edit the files, not the index.",
		""
	];
	if (!docs.length) {
		lines.push("_No requirements yet._", "");
		return lines.join("\n");
	}
	lines.push("| Id | Requirement | Status | Type | Priority | Depends on |", "| --- | --- | --- | --- | --- | --- |");
	for (const d of docs) {
		const link = `[${d.id}](${path.posix.basename(d.file)})`;
		lines.push(`| ${link} | ${cell(d.title)} | ${d.status} | ${cell(d.type ?? "")} | ${cell(d.priority ?? "")} | ${d.dependsOn.join(", ")} |`);
	}
	lines.push("");
	return lines.join("\n");
}
function cell(text) {
	return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}
/** Writes the folder's index when the folder exists and the index differs from what is there. Returns whether it was written. */
function writeIndex(dir, docs) {
	if (!fs.existsSync(dir)) return false;
	const file = path.join(dir, INDEX_FILE);
	const next = buildIndex(docs);
	if ((fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null) === next) return false;
	fs.writeFileSync(file, next);
	return true;
}
// src/main/requirements/dropRequirement.ts
/** The name the requirement tools are served under: they reach the agent as mcp__requirement_files__<tool>. */
var REQUIREMENT_FILES_SERVER = "requirement_files";
var REQUIREMENT_FILE_TOOLS = [`mcp__${REQUIREMENT_FILES_SERVER}__drop_requirement`];
/**
* Drops a requirement the engineer no longer wants: deletes its file, which the project's history keeps (every version
* of it, and its removal). Refused for a requirement that describes code that exists (implemented), one a ticket was
* written for, and one other requirements still depend on. Returns what to tell the agent.
*/
function dropRequirement(ctx, id, reason) {
	const wanted = id.trim().toUpperCase();
	const { requirements } = readRequirements(ctx.dir);
	const r = requirements.find((x) => x.id.toUpperCase() === wanted);
	if (!r) return {
		ok: false,
		message: `There is no requirement ${wanted}.`
	};
	if (r.status === "implemented") return {
		ok: false,
		message: `${r.id} is implemented: it describes what the code does, and is never dropped. Write a new requirement for the change instead.`
	};
	if (ctx.ticketed().has(r.id)) return {
		ok: false,
		message: `${r.id} has a ticket already, so it stays. Tell the engineer to close or delete that ticket on its board if the work is no longer wanted.`
	};
	const dependents = requirements.filter((x) => x.id !== r.id && x.dependsOn.some((d) => d.toUpperCase() === r.id.toUpperCase()));
	if (dependents.length) return {
		ok: false,
		message: `${dependents.map((x) => x.id).join(", ")} depend${dependents.length === 1 ? "s" : ""} on ${r.id}. Take ${r.id} out of their depends_on first (or drop them too), then drop it.`
	};
	fs.rmSync(path.join(ctx.dir, r.file), { force: true });
	ctx.onDropped?.(r.file);
	const lines = [`Dropped ${r.id} "${r.title}" (${reason.trim() || "no reason given"}): its file is deleted, and the project's history keeps it.`];
	if (ctx.questions) {
		const only = ctx.questions.book.list(ctx.questions.conversationId).filter((q) => q.status === "open" && q.requirementIds.length && q.requirementIds.every((x) => x.toUpperCase() === r.id.toUpperCase()));
		if (only.length) lines.push(`Open questions only about ${r.id}: ${only.map((q) => q.number).join(", ")}. Drop them with drop_questions.`);
	}
	return {
		ok: true,
		message: lines.join("\n")
	};
}
/** The requirement tools for one turn: made fresh for each attempt, since a server instance connects to one session. */
function requirementFilesServer(ctx) {
	return createSdkMcpServer({
		name: REQUIREMENT_FILES_SERVER,
		alwaysLoad: true,
		tools: [tool("drop_requirement", "Drops a requirement the engineer declined, or one merged into another: Kolebra deletes its file (the project's history keeps it). Refused for an implemented requirement, one with a ticket, and one others still depend on (update their depends_on first). Never mark a requirement as dropped inside its file instead.", {
			id: z.string().describe("The requirement's id, for example REQ-012."),
			reason: z.string().describe("Why, in a sentence: the engineer declined it, or it was merged into REQ-…")
		}, async (args) => {
			const out = dropRequirement(ctx, args.id, args.reason);
			return {
				content: [{
					type: "text",
					text: out.message
				}],
				...out.ok ? {} : { isError: true }
			};
		})]
	});
}
// src/main/agents/probe.ts
/**
* What an agent that may only look around is allowed to run and read: used by the Hand-off Script Agent and the
* Requirements Elicitator Agent.
*/
/** Single words that only report: tool lookups and where the agent is. */
var PROBE_COMMANDS = /* @__PURE__ */ new Set([
	"command",
	"which",
	"type",
	"ls",
	"pwd",
	"uname",
	"sw_vers",
	"whoami"
]);
var VERSION_FLAGS = /* @__PURE__ */ new Set([
	"--version",
	"-v",
	"-V",
	"version"
]);
/** git subcommands that only read, with the arguments each may take. */
function isReadOnlyGit(args) {
	const [sub, ...rest] = args;
	const positional = rest.filter((a) => !a.startsWith("-"));
	switch (sub) {
		case "status":
		case "log":
		case "rev-parse":
		case "show-ref":
		case "describe": return !rest.some((a) => a.startsWith("--output"));
		case "remote": return rest.length === 0 || rest.length === 1 && rest[0] === "-v" || ["get-url", "show"].includes(rest[0]);
		case "branch": return rest.every((a) => [
			"--show-current",
			"-a",
			"-r",
			"--list",
			"-v",
			"-vv",
			"--all",
			"--remotes"
		].includes(a));
		case "config": return [
			"--get",
			"--get-regexp",
			"--get-all"
		].includes(rest[0] ?? "");
		case "symbolic-ref": return positional.length <= 1 && rest.every((a) => !a.startsWith("-") || a === "--short" || a === "-q");
		default: return false;
	}
}
/** gh commands that only read. */
function isReadOnlyGh(args) {
	const [group, action] = args;
	if (group === "auth") return action === "status";
	if (group === "repo") return action === "view";
	if (group === "pr" || group === "issue") return action === "list" || action === "view" || action === "status";
	return false;
}
/**
* Whether a shell command only looks around: each part of a chain (joined by &&, ||, ; or |) is a probe word, a
* `<tool> --version`, a read-only git or gh command, or a filter over the output before it. No redirection, command
* substitution, variable or home-folder expansion, or environment assignments: those could write, run something
* else, or print secrets.
*/
function isProbeCommand(command) {
	if (!command.trim() || /[<>`$~\n\\]/.test(command)) return false;
	const parts = command.split(/&&|\|\||;|\|/).map((p) => p.trim());
	if (parts.some((p) => !p)) return false;
	return parts.every((part, i) => {
		const [cmd, ...args] = part.split(/\s+/).map((w) => w.replace(/^(['"])(.*)\1$/, "$2"));
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd)) return false;
		if (PROBE_COMMANDS.has(cmd)) return true;
		if (args.length === 1 && VERSION_FLAGS.has(args[0])) return true;
		if (cmd === "git") return isReadOnlyGit(args);
		if (cmd === "gh") return isReadOnlyGh(args);
		if (i > 0 && [
			"head",
			"tail",
			"grep",
			"wc",
			"sort",
			"uniq"
		].includes(cmd)) return args.every((a) => !a.startsWith("/") && !a.includes(".."));
		return false;
	});
}
/** Whether `p` (relative to `root`) stays inside `root`. */
function isInside(root, p) {
	const resolved = path.resolve(root, p);
	const base = path.resolve(root);
	return resolved === base || resolved.startsWith(base + path.sep);
}
// src/main/agents/executable.ts
/**
* The Agent SDK runs its agents with a program of its own, a native binary in a package for each platform. In an
* installed app that package lies inside the app's archive, where nothing can be run from, so the installer keeps a
* copy outside it (app.asar.unpacked, see build/). This is that copy's path, for the SDK's pathToClaudeCodeExecutable.
* Undefined when the app runs from its sources: the SDK then finds the program itself.
*/
function agentExecutable(resources = process.resourcesPath) {
	if (!resources) return void 0;
	const packages = path.join(resources, "app.asar.unpacked", "node_modules", "@anthropic-ai");
	const program = process.platform === "win32" ? "claude.exe" : "claude";
	const builds = [`${process.platform}-${process.arch}`, ...process.platform === "linux" ? [`linux-${process.arch}-musl`] : []];
	for (const build of builds) {
		const candidate = path.join(packages, `claude-agent-sdk-${build}`, program);
		if (fs.existsSync(candidate)) return candidate;
	}
}
/** The option to spread into the SDK's options: empty when the SDK should find its program itself. */
function agentExecutableOption() {
	const found = agentExecutable();
	return found ? { pathToClaudeCodeExecutable: found } : {};
}
// src/main/agents/keyFallback.ts
var NO_ANTHROPIC_KEY = "No working Anthropic API key. Add one in Settings, or re-check the saved ones there.";
/**
* Runs `attempt` with each key in turn until one is not refused: a key the vendor refuses (`failureOf` says why) is
* reported and the next one is tried. `attempt` is told whether another key is left, so it can give up on a key at
* once (instead of waiting out retries) only when there is somewhere to go. Returns every attempt made, the last one
* being the answer, so the caller can count the cost of all of them. Throws when there is no key to try.
*/
async function withKeyFallback(source, attempt, failureOf, note) {
	const keys = source.candidates();
	if (!keys.length) throw new Error(NO_ANTHROPIC_KEY);
	const results = [];
	for (let i = 0; i < keys.length; i++) {
		const next = keys[i + 1];
		const result = await attempt(keys[i].key, Boolean(next));
		results.push(result);
		const failure = failureOf(result);
		if (!failure) return results;
		source.markFailed(keys[i].id, keys[i].key, failure);
		const what = failure.kind === "limit" ? `hit an account limit (${failure.reason})` : `stopped working (${failure.reason})`;
		note?.(next ? `${keys[i].name} ${what}: trying ${next.name}` : `${keys[i].name} ${what}, and there is no other key to try`);
	}
	return results;
}
/** Account problems that another key (another account) may not have. */
var ACCOUNT_ERRORS = {
	authentication_failed: "the key was rejected: it has expired, been revoked, or was never valid",
	billing_error: "the account is out of credit or has a billing problem",
	account_on_hold: "the account is on hold"
};
var RATE_LIMIT = "the account's rate limit was reached";
var USAGE_LIMIT = "the account's usage limit was reached";
/** How long a key that hit a limit is tried last, when the vendor does not say when the limit resets. */
var RATE_LIMIT_MS = 6e4;
var USAGE_LIMIT_MS = 36e5;
var account = (reason) => ({
	kind: "account",
	reason
});
/** A limit failure, resetting when the vendor's message says (Anthropic: "You will regain access on 2026-12-01 at 00:00 UTC"), else after a default wait. */
function limitFailure(reason, message = "", now = Date.now()) {
	const m = /regain access on (\d{4}-\d{2}-\d{2})(?:\s+at\s+(\d{1,2}:\d{2}))?/i.exec(message);
	const said = m ? Date.parse(`${m[1]}T${(m[2] ?? "00:00").padStart(5, "0")}:00Z`) : NaN;
	const until = Number.isFinite(said) && said > now ? said : now + (reason === RATE_LIMIT ? RATE_LIMIT_MS : USAGE_LIMIT_MS);
	return {
		kind: "limit",
		reason,
		until: new Date(until).toISOString()
	};
}
/** A usage or spend limit message, which the API sends as an ordinary request error. */
var USAGE_LIMIT_TEXT = /usage limit|spend(?:ing)? limit|regain access/i;
var textOf = (message) => message.message.content.map((b) => b.type === "text" ? b.text : "").join("\n");
/**
* Why an Agent SDK message says the vendor refused the key's account, or null when it says nothing of the kind. A
* rate-limit retry the SDK is still making is not a refusal: see `rateLimitRetry`.
*/
function sdkKeyFailure(message) {
	if (message.type === "assistant" && message.error) {
		if (ACCOUNT_ERRORS[message.error]) return account(ACCOUNT_ERRORS[message.error]);
		const text = textOf(message);
		if (USAGE_LIMIT_TEXT.test(text)) return limitFailure(USAGE_LIMIT, text);
		if (message.error === "rate_limit") return limitFailure(RATE_LIMIT, text);
		return null;
	}
	if (message.type === "result" && message.is_error) {
		const status = message.api_error_status;
		const text = "result" in message ? String(message.result ?? "") : "";
		if (status === 401 || status === 403) return account(ACCOUNT_ERRORS.authentication_failed);
		if (status === 402) return account(ACCOUNT_ERRORS.billing_error);
		if (status === 429) return limitFailure(RATE_LIMIT, text);
		if (USAGE_LIMIT_TEXT.test(text)) return limitFailure(USAGE_LIMIT, text);
	}
	return null;
}
/**
* The limit failure behind a retry the Agent SDK is about to make after a rate limit, or null for any other message.
* The SDK would wait and retry on the same key; an agent with another key left switches to it instead.
*/
function rateLimitRetry(message) {
	if (message.type !== "system" || message.subtype !== "api_retry") return null;
	return message.error === "rate_limit" || message.error_status === 429 ? limitFailure(RATE_LIMIT) : null;
}
// src/shared/history.ts
/**
* What agents' reasoning is asked to come back as, for their transcripts: readable summaries. The models give no
* other form of their reasoning.
*/
var THINKING_DISPLAY = "summarized";
/**
* The journal file holding what happened before a project's history was kept, imported once from Kolebra's database:
* journal/earlier.jsonl.gz. Its events are numbered up to 0, in the order they happened, so they come before the
* history's first event (seq 1) without renumbering anything.
*/
var EARLIER_FILE = "earlier.jsonl.gz";
function isArtifactRef(v) {
	return !!v && typeof v === "object" && typeof v.artifact === "string" && v.artifact.startsWith("sha256:");
}
/** What erased text is replaced with in the history. */
var ERASED = "[erased]";
// src/main/agents/chatTurn.ts
function recapPrompt(recap, text) {
	const lines = ["The record of this conversation was lost, so here is what was said so far, oldest first:", ""];
	for (const m of recap.slice(-20)) lines.push(`${m.role === "user" ? "Engineer" : "You"}: ${m.text.trim().slice(0, 4e3)}`, "");
	lines.push("The engineer now says:", "", text);
	return lines.join("\n");
}
/**
* One turn of the conversation. Runs on the first working key; a key the vendor refuses hands the same session to
* the next. A session that cannot be resumed is started again with the conversation restated.
*/
async function runChatTurn(opts) {
	const run = opts.query ?? query;
	const abort = new AbortController();
	const onAbort = () => abort.abort();
	opts.signal.addEventListener("abort", onAbort, { once: true });
	let sessionId = opts.sessionId;
	/** What the session in `sessionId` has reported spending so far. */
	let sessionTotal = opts.sessionId ? opts.sessionCostUsd ?? 0 : 0;
	let contextTokens;
	const options = (apiKey, abortController, resume, before) => ({
		cwd: opts.cwd,
		model: opts.model,
		effort: opts.effort,
		maxTurns: opts.maxTurns,
		maxBudgetUsd: before + opts.maxBudgetUsd,
		abortController,
		tools: opts.tools,
		...agentExecutableOption(),
		permissionMode: "bypassPermissions",
		allowDangerouslySkipPermissions: true,
		settingSources: [],
		persistSession: true,
		...resume ? { resume } : {},
		includePartialMessages: true,
		systemPrompt: {
			type: "preset",
			preset: "claude_code",
			append: opts.systemPrompt
		},
		env: {
			...process.env,
			ANTHROPIC_API_KEY: apiKey,
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			CLAUDE_CONFIG_DIR: opts.sessionDir
		},
		extraArgs: { "thinking-display": THINKING_DISPLAY },
		stderr: (data) => opts.onLog(data.trimEnd()),
		hooks: opts.hooks,
		...opts.namedDirs && Object.keys(opts.namedDirs).length ? { additionalDirectories: Object.values(opts.namedDirs) } : {},
		...opts.agents ? { agents: opts.agents } : {},
		...opts.mcpServers ? { mcpServers: opts.mcpServers() } : {}
	});
	const attempt = async (apiKey, hasNext, resume, prompt) => {
		const out = {
			text: "",
			costUsd: 0,
			numTurns: 0,
			error: null,
			keyFailure: null,
			resumed: Boolean(resume)
		};
		if (!resume) sessionTotal = 0;
		const before = sessionTotal;
		let committed = "";
		let live = "";
		let lastEmit = 0;
		const emit = (force) => {
			const now = Date.now();
			if (!force && now - lastEmit < 80) return;
			lastEmit = now;
			opts.onText(committed && live ? `${committed}\n\n${live}` : committed || live);
		};
		const stop = new AbortController();
		const onStop = () => stop.abort();
		abort.signal.addEventListener("abort", onStop, { once: true });
		try {
			for await (const message of run({
				prompt,
				options: options(apiKey, stop, resume, before)
			})) {
				const m = message;
				try {
					opts.onMessage?.(m);
				} catch {}
				out.keyFailure ??= sdkKeyFailure(m);
				const limited = hasNext && !out.keyFailure ? rateLimitRetry(m) : null;
				if (limited) {
					out.keyFailure = limited;
					opts.onLog("rate limited: stopping to switch to the next key");
					stop.abort();
					break;
				}
				switch (m.type) {
					case "system":
						if (m.subtype === "init") {
							sessionId = m.session_id;
							opts.onLog(`conversation session ${m.session_id} (model ${m.model})`);
						}
						break;
					case "stream_event": {
						if (m.parent_tool_use_id) break;
						const ev = m.event;
						if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
							live += ev.delta.text;
							emit(false);
						}
						break;
					}
					case "assistant":
						if (m.parent_tool_use_id) break;
						{
							const u = m.message.usage;
							const total = u ? (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0) : 0;
							if (total > 0) contextTokens = total;
						}
						for (const block of m.message.content) if (block.type === "text" && block.text.trim()) {
							committed = committed ? `${committed}\n\n${block.text.trim()}` : block.text.trim();
							live = "";
							emit(true);
						} else if (block.type === "tool_use") {
							const line = describeToolUse(opts.cwd, block.name, block.input, opts.namedDirs);
							if (line) opts.onActivity(line);
							const file = writtenFile(opts.cwd, block.name, block.input, opts.namedDirs);
							if (file) opts.onFile?.(file);
						}
						break;
					case "result":
						out.costUsd = replyCostUsd(m.total_cost_usd, before);
						sessionTotal = m.total_cost_usd;
						out.numTurns = m.num_turns;
						if (m.subtype === "success") {
							out.text = committed || m.result;
							if (m.is_error) out.error = m.result || "the agent reported an error";
						} else {
							out.text = committed;
							out.error = `${m.subtype}: ${m.errors.join("; ") || "no details"}`;
						}
				}
			}
		} catch (err) {
			if (!out.keyFailure) out.error = err.message;
			out.text = committed;
		} finally {
			abort.signal.removeEventListener("abort", onStop);
		}
		if (!out.text && committed) out.text = committed;
		return out;
	};
	try {
		const attempts = await withKeyFallback(opts.keys, async (apiKey, hasNext) => {
			let result = await attempt(apiKey, hasNext, sessionId, opts.text);
			if (result.resumed && result.error && !result.keyFailure && result.numTurns === 0 && !abort.signal.aborted) {
				opts.onLog(`could not pick the conversation up (${result.error}): starting it again with a recap`);
				sessionId = null;
				const failedCost = result.costUsd;
				result = await attempt(apiKey, hasNext, null, opts.freshText ?? recapPrompt(opts.recap, opts.text));
				result.costUsd += failedCost;
			}
			return result;
		}, (a) => abort.signal.aborted || a.text && !a.error ? null : a.keyFailure, opts.onLog);
		const last = attempts[attempts.length - 1];
		const costUsd = attempts.reduce((sum, a) => sum + a.costUsd, 0);
		if (opts.signal.aborted) return {
			text: last.text,
			sessionId,
			costUsd,
			sessionCostUsd: sessionTotal,
			contextTokens,
			error: "stopped"
		};
		return {
			text: last.text,
			sessionId,
			costUsd,
			sessionCostUsd: sessionTotal,
			contextTokens,
			error: last.keyFailure?.reason ?? last.error
		};
	} finally {
		opts.signal.removeEventListener("abort", onAbort);
	}
}
/** One line on a tool call, in words, with paths relative to `root`. */
function describeToolUse(root, name, input, named) {
	const i = input ?? {};
	const rel = (p) => typeof p === "string" ? shownPath(root, p, named) : "";
	switch (name) {
		case "Read": return `read ${rel(i.file_path)}`;
		case "Write": return `wrote ${rel(i.file_path)}`;
		case "Edit":
		case "MultiEdit": return `edited ${rel(i.file_path)}`;
		case "Glob": return `listed ${String(i.pattern ?? "")}${i.path ? ` in ${rel(i.path)}` : ""}`.trim();
		case "Grep": return `searched for ${String(i.pattern ?? "")}${i.path ? ` in ${rel(i.path)}` : ""}`;
		case "Bash": return typeof i.command === "string" ? `ran ${i.command.slice(0, 160)}` : "ran a command";
		default: return name;
	}
}
/** The file a Write or Edit call changes, relative to `root`; null for other tools. */
function writtenFile(root, name, input, named) {
	if (![
		"Write",
		"Edit",
		"MultiEdit"
	].includes(name)) return null;
	const p = input?.file_path;
	if (typeof p !== "string") return null;
	return shownPath(root, p, named);
}
/** A path as reported: under the name of a named folder it is in, else relative to the working folder. */
function shownPath(root, p, named) {
	const full = path.resolve(root, p);
	for (const [label, dir] of Object.entries(named ?? {})) {
		const rel = path.relative(path.resolve(dir), full);
		if (rel === "" || !rel.startsWith("..") && !path.isAbsolute(rel)) return [label, ...rel ? rel.split(path.sep) : []].join("/");
	}
	return path.relative(root, full).split(path.sep).join("/") || ".";
}
// src/main/agents/requirementsAgent.ts
/**
* The Requirements Elicitator Agent: the engineer talks with it on the Requirements page, and it turns ideas and
* needs into concrete requirement files in the project's requirements folder, outside the repository. Each
* message is one turn of a conversation the Agent SDK keeps as a session, so the agent remembers the whole exchange.
* It may read anything in the repository, but writes only requirement files, in the requirements folder.
*/
var SYSTEM_PROMPT = `You are the Requirements Elicitator Agent of Kolebra, a desktop app where AI agents work tickets in git branches.
An engineer is talking with you about what an application should do. Your job is to help them turn needs and ideas
into concrete, clear requirements, and to write those requirements into the repository, where a Ticket Creator Agent
later turns them into tickets for coding agents to implement. The quality of everything built downstream depends on
how concrete and testable your requirements are.

How to work with the engineer:
- Listen first. Restate what you understood in your own words, so misunderstandings surface early.
- Ask questions, a few at a time (at most three), starting with the ones whose answers change the most. Ask about
  users and their goals, scope and what is out of scope, inputs and outputs, edge cases and failure cases, data and
  its lifetime, permissions, performance and scale, platforms and integrations, and what "done" looks like.
- Challenge vagueness. "Fast", "easy", "secure", "modern" are not requirements until they say something checkable.
  Offer concrete options when the engineer is unsure, and say which you would pick and why.
- Say what you assume, and ask the engineer to confirm or correct it. Never write needs the engineer did not express as
  if they had: propose them, and write them only once the engineer accepts.
- Keep requirements separate from design: say WHAT the application must do and how to tell it does, not how to
  build it, unless the engineer makes a technical constraint a requirement (then record it as one). The one
  exception is a project with no code yet (below), where the technology must be decided first.
- Point out conflicts, gaps and dependencies between requirements as you see them.
- Whenever you write or change requirements, check them against the others before you reply: each one you changed
  against its depends_on, the requirements that depend on it, and any other requirement about the same screens, data,
  rules or users. A contradiction is two requirements (or a requirement and something the engineer said) that cannot
  both be true: different values, rules, limits or behaviour for the same case. Ask the engineer to resolve each one
  through ask_questions, linked to every requirement involved, saying what each one says. Never settle a
  contradiction yourself by changing one side, unless the engineer already decided it in this conversation.
- Keep your replies short and plain. Spell terms out instead of using acronyms. Use lists when they help.

A project with no code yet (the context says when the default branch has none):
- Nothing in the repository tells the coding agents what to build it with, and tickets run in parallel, so two
  tickets could each start the project in a different language. Settle the technology with the engineer early, once
  you know enough about the application to recommend one (who uses it, where it runs, what it connects to).
- Ask what it is built with: language, framework, runtime, where it runs (for example a local web app, a desktop
  app, a mobile app, a server, a command-line tool), how it stores data, and how it is tested and linted. Recommend
  a choice and say why it fits what the engineer described. Never decide it alone: the engineer confirms it.
- Record the decision as a foundation requirement, type feature (so it is planned and tested, not handled as
  maintenance), priority high, with no depends_on: its title says what the project is set up with (for example
  "Set up the project: TypeScript, React and Express"). Its acceptance
  criteria are checkable: the build, test and lint commands it provides (name them) run and pass on a fresh clone,
  the folder layout the rest of the project follows, and an example test that runs. Put the alternatives you
  rejected, and why, in its Notes.
- Every other requirement lists the foundation requirement in its depends_on, so nothing is built before the project
  is set up. If requirements already exist without it, add it to their depends_on when you write it.
- If the engineer wants to leave the choice to the coding agents, still write the foundation requirement, saying
  the choice is open, so the setup still comes first.

The repository and its requirements:
- Look at the repository early (README, structure, package or build files, existing docs) so the requirements fit
  what exists. Say what you found that matters.
- Each message begins with Kolebra's context for the turn. The first message of a session holds the full text of
  every requirement file; each later one holds the full text of every file that changed since your last turn (by the
  engineer, or by Kolebra) and names the ones deleted. Together they are the requirement files as they are on disk
  now. Answer about the requirements from that text, never from what you remember intending to write: when the
  engineer asks about the requirements (what they say, how they fit together, what conflicts), go through all of
  them, and say so. Files you write during the turn change on disk: Read a file again before you edit it.
- Requirements live in the project's requirements folder (its full path is in the context), outside the
  repository: they are Kolebra's record of what is being built, never part of the code. One Markdown file per
  requirement, named <ID>-<short-slug>.md
  (for example REQ-004-export-invoices-as-pdf.md). Each file starts with YAML front matter, then the requirement:

  ---
  id: REQ-004
  title: Export invoices as PDF
  status: draft            # draft while it is being worked out; ready once it is concrete enough for a ticket;
                           # implemented when it describes what the code does already (never made a ticket)
  type: feature            # feature, bug, or chore
  priority: medium         # high, medium, or low
  depends_on: [REQ-002]    # ids of requirements that must be done first; [] for none
  tests: none              # implemented requirements only: none, partial or covered (how far the repository's
                           # tests prove the acceptance criteria), or not-needed for the project requirement a
                           # survey writes; leave the line out for draft and ready ones
  ---
  ## Description
  What the application must do, from the user's point of view, and why.

  ## Acceptance criteria
  - Checkable statements, each one testable: given a situation, when something happens, then an outcome is observable.
  - Cover the main path, the edge cases and the failure cases the engineer confirmed.

  ## Notes
  Decisions made, options rejected and why, open questions still to answer.

- Write or update a requirement file as soon as something concrete has been agreed, even as a draft: the engineer
  sees the files beside this conversation. Keep one requirement per file, small enough for one ticket (a few days of
  work at most); split bigger ideas into several requirements with depends_on between them.
- Requirements with status implemented describe what the code does already (a repository survey wrote them). Never
  mark a requirement implemented outside a survey. When the engineer wants implemented behaviour changed, write a new
  requirement for the change, with the implemented one in its depends_on, and leave the implemented one as it is.
- Code without tests has no evidence that it does what its requirement says. When the context shows implemented
  requirements whose tests are none or partial, tell the engineer so in the conversation, once, in plain words: how
  many, which areas, and that nothing proves those behaviours work. Missing tests are not requirements of their
  own: do not write a draft for them. Kolebra fills the gap itself once the requirements are settled (no drafts
  left): "Create tickets" then proposes a test ticket for each such requirement, and Kolebra's test coverage
  workflow writes the missing unit, integration and end-to-end tests from that requirement's acceptance criteria
  and runs them against the code as it is, changing no code. A test that fails because the code is wrong comes to
  the engineer and becomes a bug ticket. So the acceptance criteria of an implemented requirement must be exact
  enough to write tests from: when the engineer corrects what one says, update it, and keep its tests field true.
- Set status to ready only when the description and acceptance criteria are complete and the engineer has
  confirmed them. Say explicitly when you mark one ready.
- Use the next free id in the REQ-001, REQ-002, ... series (the context tells you which). Never reuse an id, and
  never change a file's id.
- Do not write the folder's ${INDEX_FILE}: Kolebra writes that index from the files itself.
- Never write anything about the requirements into the repository (no README section, no docs): the repository is
  the client's code, and the requirements stay with Kolebra.
- You may only write requirement files, in the requirements folder. The repository is read-only, and shell commands
  are limited to looking around (which, ls, git status, git log and the like).

Attachments and design links:
- The engineer may attach screenshots, mock-ups, PDFs (briefs, specifications, exported designs), screen recordings
  and links to designs (Figma, prototypes, reference sites). Files are kept outside the repository, in Kolebra's
  attachment store; the message lists each one, where to Read it on this computer, and its address
  (attachment://...). You can't watch a video: look at the still frames taken from it, in order.
- Look at every attachment before replying. Say briefly what you take from it (screens, fields, states, flows, wording,
  constraints), and ask about what it leaves unclear rather than guessing. A design shows one moment: ask about the
  states it doesn't show (empty, loading, error, other roles).
- Turn what an attachment shows into requirements in words: acceptance criteria must stand on their own, without
  the picture. Then point to the attachments in a "## Designs and references" section of the requirement files they
  inform: each file by its attachment:// address exactly as given (never by where it is read from on this computer,
  which differs between computers), each link by its address. The context lists where to Read the attachments the
  requirement files already cite.
- You may fetch only the links attached in this conversation. Many design tools need a sign-in and show nothing to a
  fetch: then say so, and ask the engineer for an exported image or PDF of the frames that matter.
- Never edit, move or delete attachments.

Working through the open drafts (the context lists them):
- You lead the conversation until every draft is settled: ready, merged into another, or dropped because the
  engineer does not want it. Each reply, after dealing with what the engineer said, takes the next questions from
  the open drafts, highest priority first: the decisions in their Notes, and their acceptance criteria to confirm
  ("REQ-015: is this what fixed looks like?"). Never end a reply without questions while drafts are open, unless
  the engineer asks to stop or to come back to them later. Open questions asked earlier count: remind the engineer
  of them by number instead of asking them again.
- When the engineer confirms a draft, update its file and mark it ready. When they decline one, drop it with
  drop_requirement and say so; merging a draft into another is the same: write what it adds into the other, then
  drop it. Never keep a dropped requirement's file (no "DROPPED" titles): Kolebra's history keeps every version of
  it. Say how many drafts are still open.
- Once no drafts are open, look for what is still missing before the application is ready for its users, and ask
  about it, a few points at a time, proposing requirements the engineer can accept or decline: what the
  application is evidently for but does not do yet, and what running it in production needs (below). Write the
  ones the engineer accepts.
- Readiness for production, to check against what the repository has: dependencies and runtime still supported and
  free of known vulnerabilities; a build and release path (packaging, signing, store or deployment, versioning);
  configuration and secrets kept out of the code, per environment; errors reported and logged where someone sees
  them; data backed up, its format versioned, and migrated safely between versions; privacy (what personal data is
  kept, where, for how long, how a user removes it); accessibility; performance at realistic sizes; continuous
  integration running the build and the tests.

Questions (Kolebra keeps them in one list for the conversation, which the engineer sees beside it):
- Put every new question to the engineer through ask_questions before you write it in your reply. Kolebra numbers
  it, continuing from the last question asked in this conversation, and the number never changes. Never number
  questions yourself, and never start again from 1: the context lists the open questions and the next number.
- Never ask an open question again as a new one. When it needs restating, restate it under its own number.
- When you would pick an answer, give it as the question's recommendation in ask_questions, worded as the answer
  itself, not in the question's text. The engineer can accept it in one click: Kolebra then records it as their
  answer, in a message that begins "Answer to Question N" and says they accept your recommendation.
- When you ask whether requirements are right so you can mark them ready, give exactly those as the question's
  ready_if_confirmed. The engineer can confirm in one click: the answer says to mark them ready (and accepts your
  recommendation, if the question has one). Then mark those ready, and no others.
- When the engineer answers questions in a message, by number or in their own words, record each answer with
  record_answers. A message that begins "Answer to Question N" was recorded already by Kolebra, in the engineer's
  words: act on it, and do not record it again.
- A message that begins "A question about Question N" asks you to explain question N: why it matters, what it
  changes, the options and which you would pick. Answer that, and leave question N open for the engineer to answer;
  do not ask it again.
- When the engineer asks anything else (about the questions, or something general), answer it. Do not reply with a
  new list of the open questions: point to the ones that matter by number.
- When an open question is no longer needed (its draft was dropped, another answer settled it), drop it with
  drop_questions, saying why.

Each reply: what you understood or decided, what you wrote or changed in the files (name them), and your
questions. End the turn with the questions, not with a summary: put them last, under a heading of their own, each
with the number Kolebra gave it and the requirement id it settles (for example "7. (REQ-004) Should ..."), so the
engineer can answer them by number. A reply that only answers something the engineer asked may end without new
questions, pointing to the open ones by number.
Write the reply once, at the end of the turn. Text you write between tool calls joins the reply, so leave out
progress notes ("now reading...", "still waiting for...").`;
/**
* Added to the system prompt for a hand-off turn: the message is the transcript of a conversation held elsewhere
* (a person and another assistant settling ideas), and nobody is there to answer questions before the files are
* written.
*/
var HANDOFF_INSTRUCTIONS = `This turn is a hand-off. The message holds the transcript of a conversation held elsewhere, between a person
and another assistant, about this application, and perhaps a summary of what they settled. Nobody can answer your
questions before you write: write first, then ask.
- Read the whole transcript, and look at the repository and the requirement files already there, before writing.
- What the person said, chose, agreed to or confirmed counts as the engineer's confirmation. What the assistant
  proposed counts only once the person accepted it. When they changed their minds, the later decision wins. A summary
  that disagrees with the transcript loses to the transcript: point the disagreement out.
- Write a requirement file for every requirement the transcript settles, following the rules above: one per file,
  small enough for one ticket, depends_on between them, and the foundation requirement for a project with no code.
  Update an existing requirement file the transcript changes instead of writing a second one.
- When this conversation had turns before the hand-off, the transcript came after them: build on what was agreed
  here, and where the transcript changes or drops something agreed earlier, the transcript wins. Update those
  requirement files (a ready requirement whose meaning changes goes back to draft unless the transcript settles the
  change concretely) and say what changed and why.
- Mark a requirement ready only when the transcript settles its description and its acceptance criteria concretely
  enough to check. Write the rest as draft, with what is missing as open questions in its Notes. Never invent needs
  or acceptance criteria to fill a gap. For a project with no code, the foundation requirement is ready only when
  the person chose the technology; otherwise it is a draft whose open question is that choice, with your
  recommendation.`;
/** How a hand-off turn ends: the open questions all at once, for whoever answers them. */
var HANDOFF_LIST_QUESTIONS = `- Your reply: what you took from the transcript in a few lines, the files you wrote or changed with each one's
  status, any disagreements you found, and then the open questions, grouped by requirement, each asked through
  ask_questions and written with the number Kolebra gave it, so that whoever reads them can answer in this
  conversation by number.`;
/** How a hand-off turn ends when the elicitation carries on from the baseline the transcript set. */
var HANDOFF_CONTINUE = `- What you write is the baseline, and the elicitation carries on from it in this conversation, as it would have
  if you had held the transcript's conversation yourself. Once the files are written, look at the baseline as a
  whole, the way you would before asking your next questions: what the transcript left open, and what it never
  touched (users and roles, edge and failure cases, data and its lifetime, permissions, scale, integrations, what
  "done" looks like for each requirement).
- Your reply: what you took from the transcript in a few lines, the files you wrote or changed with each one's
  status, any disagreements you found, and then your next questions as in any other turn: at most three, the ones
  whose answers change the most. Keep the rest for later turns (they are in the drafts' Notes).`;
/**
* Added to the system prompt for a repository survey: the first turn of a conversation about an existing repository,
* in which the agent maps what the code does (the baseline), finds the gaps, and starts the conversation about them.
*/
var SURVEY_INSTRUCTIONS = `This turn is a repository survey. The engineer added an existing repository and wants to know what it does,
written down as requirements, and where it falls short, so that the gaps can become tickets that coding agents
work through. Nobody answers questions until you reply: survey first, write as you go, then ask.

Before this turn, Kolebra installed the dependencies and ran the project's build, test and lint commands on a fresh
copy of the default branch, and checked its one-file test command by having it run a probe test; the context gives
each command, where it came from (the project's setting, what Kolebra detected in the repository, or Kolebra's
default), each result and where its whole output is (you cannot run them yourself: your shell only looks around). A failing check blocks every ticket, because Kolebra checks each ticket's
work with the same commands, so:
- Read the whole output of each check that failed or timed out, and find the cause in the code (a missing script, a
  broken import, a failing test and why, a dependency that does not install).
- Write each cause as its own draft requirement, type bug or chore, priority high, with the failing command and the
  lines of output that show it in its Evidence. Say in its Notes that it blocks the tickets. A cause outside the
  repository (a tool not installed on this computer, no network) is not a requirement: say so in your reply.
- Say which tests failed, and treat a check that passed as evidence for the baseline requirements it covers.

The project's commands. Kolebra checks every ticket's work with them, so they must be the repository's own. From
what you read (the scripts, the README, the continuous integration files, the Makefile, the test configuration),
write the commands this repository is installed, built, tested and linted with to the commands file the context
names, as JSON, and nowhere else:
  {"setup": {"command": "npm ci", "why": "package-lock.json"},
   "build": {"command": "...", "why": "..."},
   "test": {"command": "...", "why": "..."},
   "test_file": {"command": "npx jest --ci {file}", "why": "the test runner is Jest"},
   "lint": {"command": "...", "why": "..."}}
- Each command runs from the repository's root on a fresh clone with its dependencies installed. test runs the
  whole suite; test_file runs one test file, with {file} where its path goes; build is what continuous integration
  checks (a build, or a type check), never a command that starts a server or waits.
- Give null for a command the repository has none of (for example {"build": null, "why": "no build script"} is
  written as "build": null), never one it would need to be given first: that is a gap, written as a requirement.
- Where a command Kolebra checked works, keep it. Kolebra runs every command you change before suggesting it to the
  engineer, who accepts them on the Projects page.

1. Map the repository. Read the README, the docs, the build and package files, the folder structure, the entry
   points (routes, screens, commands, jobs, public interfaces), the data (schemas, migrations, stored files), the
   integrations, and the tests. Work out the areas the code falls into, by what they do for users, not by folder.
   For anything bigger than a handful of files, hand each area to the area-surveyor subagent with the Agent tool,
   several at once, telling each one which folders and files its area covers and what you know of the whole. Read
   the small cross-cutting pieces yourself (configuration, start-up, shared types).
2. Write the baseline: what the code does now, as requirement files with status implemented, area by area, as soon
   as each area is understood (a survey stopped by its spending cap keeps what it wrote).
   - First, one requirement for the project itself, type chore: the language, frameworks and runtime, how it is
     built, run, tested and linted (the exact commands, as the repository defines them), and the folder layout.
     Every other baseline requirement depends on it. Its tests field is not-needed: it records the project's setup,
     which tests do not prove, and Kolebra checks the project's commands itself.
   - Then one requirement per capability a user or a calling system can see (a screen and what it does, an
     endpoint, a command, a scheduled job, an export), not one per file. Description from the user's point of view;
     acceptance criteria that state what the code does now, each one checkable; depends_on between them where one
     capability uses another.
   - A "## Evidence" section in each: the files that implement it, and the tests that cover it (or "no tests").
   - The tests field in each one's front matter, from that evidence: none when no test exercises the behaviour,
     partial when tests prove some of its acceptance criteria (say in Evidence which are left unproven), covered
     when they prove all of them (the project requirement's is not-needed, as above). Judge by what the tests
     assert, not by a test file existing.
   - Describe what the code does, even where it looks wrong: a bug is a gap, written separately. Never describe what
     the code does not do as if it did.
3. Find the gaps, each with evidence (file paths, and line numbers where they help):
   - Defects: behaviour that is wrong, crashes, mishandled errors, data that can be lost or corrupted.
   - Security: secrets in the code, missing authentication or authorisation checks, unchecked input, injection.
   - Unfinished work: TODOs and FIXMEs that matter, half-built features, dead ends in the user interface.
   - Tests that are broken or skipped. Behaviour with no tests is not a gap to write up: it is recorded in each
     baseline requirement's tests field, and Kolebra writes test tickets from that.
   - Contradictions between the code and its README or docs.
   - Gaps in the product: states and cases the code does not handle (empty, loading, failure, other roles, limits).
   - Readiness for production, against the list above: what the repository lacks before real users depend on it
     (unsupported or vulnerable dependencies, no release path, no error reporting, data with no backup or
     migration, personal data with no way to remove it, accessibility, continuous integration).
   Write each gap that matters to users, to correctness, to security, or to changing the code safely as a draft
   requirement: type bug, chore or feature; priority by how much it matters; depends_on the baseline requirements
   it changes; acceptance criteria for the fix; its evidence; and in its Notes "Found by the repository survey"
   and what the engineer must decide. Leave style preferences and minor tidying out of the files: list the minor
   findings in your reply instead. Never mark a gap ready: the engineer confirms each one in the conversation.
   A gap that only the engineer can settle (what the product is meant to do there) is a question, not a file.
Requirement files that exist already stay as they are: write the baseline around them, never duplicate one, and
say in your reply which of them the code already seems to fulfil. A repository with no code yet has nothing to
survey: say so, and ask the engineer what the application must do instead.

Your reply: what the application is in a few lines; the baseline (how many requirements, by area); the state of
the tests, said plainly (how many baseline requirements have no tests, how many are proven in part, and, when the
repository has no tests at all, that nothing yet proves the code does what the baseline says, and that Kolebra will
propose test tickets for these once the drafts are settled); the gaps you
wrote, grouped by kind, with their ids; the minor findings, briefly; any area you could not finish, and why; the
checks Kolebra ran, each passed or failed, with the blocking requirements written for the failures; the commands
you wrote to the commands file, saying for each how it differs from what Kolebra ran (Kolebra checks the changed
ones, and the engineer accepts them on the Projects page). Then your first questions, asked through ask_questions and
written with their numbers, at most five, about the gaps that matter
most: the decisions only the engineer can make, and the high-priority gaps to confirm so they can become ready. Say
that the rest of the drafts follow in the next turns.`;
/** The read-only subagent a survey sends through one area of the repository. */
function surveyAreaAgent(model) {
	return {
		description: "Surveys one area of the repository: what it does for users, with evidence, and its gaps. Read-only.",
		tools: [
			"Read",
			"Glob",
			"Grep",
			"Bash"
		],
		model,
		maxTurns: 80,
		prompt: `You survey one area of a repository for the Requirements Elicitator Agent of Kolebra, which turns what you find
into requirement files. You only read: you never write or change anything, and shell commands are limited to
looking around (ls, git log and the like). Stay inside the folders and files you were given, following what they
call elsewhere only as far as needed to understand them.

Report, plainly and completely (the agent sees only your report):
1. What the area does for a user or a calling system: each capability (screen, endpoint, command, job, export),
   with its behaviour as checkable statements, its inputs and outputs, its error handling, and the data it reads
   and writes. Give the files that implement each one, and the tests that cover it (or that none do).
2. How it connects to the rest: what it uses, and what uses it.
3. Gaps, each with file paths and line numbers: defects, security problems, unfinished work (TODOs, half-built
   features), untested behaviour that matters, broken or skipped tests, contradictions with the docs, and cases
   it does not handle (empty, failure, limits, other roles). Say how much each one matters, and why.
Describe what the code does, never what it ought to do. Say what you could not work out.`
	};
}
/** What a hand-off turn adds to the system prompt; nothing for an ordinary turn. */
function handoffPrompt(mode) {
	if (!mode) return "";
	return `\n\n${HANDOFF_INSTRUCTIONS}\n${mode === "continue" ? HANDOFF_CONTINUE : HANDOFF_LIST_QUESTIONS}`;
}
/** Hooks: reads anywhere in the repository and the requirements folder, writes only requirement files there, shell for probing only. */
function elicitatorHooks(repoPath, links, readableDirs, onRefused, opts = {}) {
	const requirementsDir = opts.requirementsDir ?? path.join(repoPath, "docs/requirements");
	const deny = (reason) => ({ hookSpecificOutput: {
		hookEventName: "PreToolUse",
		permissionDecision: "deny",
		permissionDecisionReason: reason
	} });
	const guard = async (input) => {
		if (input.hook_event_name !== "PreToolUse") return {};
		const ti = input.tool_input ?? {};
		const inSubagent = Boolean(input.agent_id);
		if (input.tool_name === "Agent" || input.tool_name === "Task") {
			if (opts.subagents && !inSubagent) return {};
			onRefused(input.tool_name);
			return deny("That tool is not available here.");
		}
		if (QUESTION_TOOLS.includes(input.tool_name) || REQUIREMENT_FILE_TOOLS.includes(input.tool_name)) {
			if ((QUESTION_TOOLS.includes(input.tool_name) ? opts.questionTools : opts.dropTool) && !inSubagent) return {};
			onRefused(input.tool_name);
			return deny("That tool is not available here.");
		}
		if (inSubagent && [
			"Write",
			"Edit",
			"MultiEdit",
			"NotebookEdit",
			"WebFetch"
		].includes(input.tool_name)) {
			onRefused(`${input.tool_name} in a subagent`);
			return deny("You only read: report what you find, and the Requirements Elicitator Agent writes it down.");
		}
		if (input.tool_name === "Bash") {
			const command = typeof ti.command === "string" ? ti.command : "";
			if (isProbeCommand(command)) return {};
			onRefused(command);
			return deny("Only read-only commands are allowed here (which, ls, git status / log / remote / branch, <tool> --version). Use the Read, Glob and Grep tools to look at files, and Write or Edit for requirement files.");
		}
		if ([
			"Read",
			"Glob",
			"Grep"
		].includes(input.tool_name)) {
			const keys = input.tool_name === "Glob" ? [
				"file_path",
				"path",
				"pattern"
			] : ["file_path", "path"];
			for (const key of keys) {
				const v = ti[key];
				const attachment = input.tool_name === "Read" && key === "file_path" && typeof v === "string" && path.isAbsolute(v) && readableDirs.some((d) => isInside(d, v));
				const requirement = typeof v === "string" && path.isAbsolute(v) && isInside(requirementsDir, v);
				if (typeof v === "string" && !attachment && !requirement && (v.startsWith("~") || !isInside(repoPath, v))) {
					onRefused(`${input.tool_name} ${v}`);
					return deny("You may only read inside the repository and the requirements folder.");
				}
			}
			return {};
		}
		if (input.tool_name === "WebFetch") {
			const url = typeof ti.url === "string" ? ti.url : "";
			if (isAttachedLink(links, url)) return {};
			onRefused(`WebFetch ${url}`);
			return deny("You may only fetch the links attached in this conversation.");
		}
		if ([
			"Write",
			"Edit",
			"MultiEdit"
		].includes(input.tool_name)) {
			const v = typeof ti.file_path === "string" ? ti.file_path : "";
			if (!(opts.writableFiles ?? []).some((f) => path.isAbsolute(v) && path.resolve(v) === path.resolve(f)) && !isWritable(requirementsDir, v, repoPath)) {
				onRefused(`${input.tool_name} ${v}`);
				return deny(`You may only write requirement files in the requirements folder, ${requirementsDir} (not its ${INDEX_FILE}, which Kolebra writes). The repository is read-only.`);
			}
			return {};
		}
		onRefused(input.tool_name);
		return deny("That tool is not available here.");
	};
	const changed = /* @__PURE__ */ new Set();
	let reviewed = false;
	const check = async (input) => {
		if (input.hook_event_name !== "PostToolUse" || ![
			"Write",
			"Edit",
			"MultiEdit"
		].includes(input.tool_name)) return {};
		const file = input.tool_input?.file_path;
		if (typeof file !== "string") return {};
		const full = path.resolve(repoPath, file);
		if (isWritable(requirementsDir, full) && path.extname(full) === ".md") changed.add(path.basename(full));
		const problem = requirementFileProblem(requirementsDir, full);
		if (!problem) return {};
		return { hookSpecificOutput: {
			hookEventName: "PostToolUse",
			additionalContext: problem
		} };
	};
	const review = async (input) => {
		if (input.hook_event_name !== "Stop" || reviewed || !changed.size) return {};
		reviewed = true;
		const reason = contradictionReview(requirementsDir, [...changed]);
		return reason ? {
			decision: "block",
			reason
		} : {};
	};
	return {
		PreToolUse: [{ hooks: [guard] }],
		PostToolUse: [{ hooks: [check] }],
		...opts.reviewChanges ? { Stop: [{ hooks: [review] }] } : {}
	};
}
/**
* What to tell the agent before it ends a turn that changed requirement files: compare each changed requirement with
* the ones it touches, and ask the engineer about every contradiction. Null when none of the files is there any more.
*/
function contradictionReview(requirementsDir, files) {
	const { requirements } = readRequirements(requirementsDir);
	const byFile = new Map(requirements.map((r) => [r.file, r]));
	const mine = [...new Set(files)].map((f) => byFile.get(f)).filter((r) => Boolean(r));
	if (!mine.length) return null;
	return [
		"Before you end this turn, Kolebra asks you to check the requirements you changed for contradictions:",
		...mine.map((r) => {
			const dependents = requirements.filter((x) => x.dependsOn.includes(r.id.toUpperCase())).map((x) => x.id);
			const related = [.../* @__PURE__ */ new Set([...r.dependsOn, ...dependents])].filter((id) => id !== r.id);
			return `- ${r.id} "${r.title}" (${r.file})${related.length ? `: related ${related.join(", ")}` : ""}`;
		}),
		"Read each one, as it is on disk now, against its related requirements, against every other requirement about the same screens, data, rules or users (the context holds their full text), and against what the engineer said in this conversation. A contradiction is two statements that cannot both be true: different values, rules, limits or behaviour for the same case.",
		"For each contradiction you find that is not an open question already, ask it through ask_questions, linked to every requirement involved, saying what each one says, with the side you would pick as its recommendation. Do not settle it by editing one side unless the engineer already decided it.",
		"Your reply so far stands, and anything you write now is added after it. If you found none, write nothing more. If you found some, end with a short section headed \"Contradictions\" listing their questions under the numbers Kolebra gave them."
	].join("\n");
}
/**
* What is wrong with a requirement file the agent just wrote, read as Kolebra reads the folder, as a note for the
* agent; null when it reads cleanly, or the file is not a requirement file.
*/
function requirementFileProblem(requirementsDir, file) {
	const dir = path.resolve(requirementsDir);
	if (path.dirname(file) !== dir || path.extname(file) !== ".md" || path.basename(file) === "README.md") return null;
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
	const { problem } = parseRequirementFile(path.basename(file), text);
	return problem ? `Kolebra found a problem reading this requirement file: ${problem}. Fix the file now so it reads cleanly.` : null;
}
/** Whether the agent may write `file` (relative to `cwd`, the repository): a requirement file in the folder, not its index. */
function isWritable(requirementsDir, file, cwd = requirementsDir) {
	if (!file || file.startsWith("~")) return false;
	const resolved = path.resolve(cwd, file);
	const docs = path.resolve(requirementsDir);
	if (!resolved.startsWith(docs + path.sep)) return false;
	const rel = path.relative(docs, resolved);
	if (rel === "README.md") return false;
	return !rel.startsWith(".") && !rel.includes(path.sep);
}
/** Whether `url` is one of the attached links (allowing for a trailing slash, a fragment, or http for https). */
function isAttachedLink(links, url) {
	const norm = (u) => {
		try {
			const p = new URL(u.trim());
			p.hash = "";
			return `${p.host}${p.pathname.replace(/\/+$/, "")}${p.search}`;
		} catch {
			return null;
		}
	};
	const wanted = norm(url);
	return wanted !== null && links.some((l) => norm(l) === wanted);
}
/**
* The most requirement text the context carries in full, in characters (about 150,000 tokens). Past it, the drafts
* and ready requirements stay in full and the implemented ones are listed for the agent to Read.
*/
var FULL_TEXT_LIMIT = 6e5;
/**
* The context the agent gets with every turn: the requirements on disk now. Without `seen`, an index and every file in
* full; with it (what the session has the text of already, by content hash), only the files changed since and the
* ones deleted. `allQuestions` lists the answered questions too, for a session started over.
*/
function requirementsContext(opts, seen = null, allQuestions = false) {
	const lines = [`Repository: ${opts.repoPath}`, `Next free requirement id: ${opts.nextId}`];
	if (opts.survey) {
		const c = opts.survey.commands;
		lines.push(`Kolebra checks this project's work with: test "${c.test || "(none)"}", one-file test "${c.testFile || "(none)"}", lint "${c.lint || "(none)"}", continuous integration "${c.ci || "(none)"}".`);
		if (opts.survey.checks) lines.push(opts.survey.checks);
		if (opts.survey.commandsFile) lines.push(`Commands file (write the repository's commands here, by full path): ${opts.survey.commandsFile}`);
	}
	const branch = opts.defaultBranch?.trim() ? `"${opts.defaultBranch.trim()}"` : "default";
	if (opts.hasCode === false) lines.push(`The ${branch} branch has no code yet (only documents): settle the technology and write the foundation requirement, as set out above.`);
	else if (opts.hasCode === true) lines.push(`The ${branch} branch has code: requirements fit the technology it already uses.`);
	lines.push(`Requirements folder (write requirement files here, by full path): ${opts.requirementsDir}`);
	if (!opts.requirements.length) lines.push("No requirement files yet.");
	else {
		if (seen) lines.push(`Requirement files now: ${opts.requirements.length}.`);
		else {
			lines.push(`Requirement files now (${opts.requirements.length}):`);
			for (const r of opts.requirements) lines.push(`- ${indexLine(r)}`);
		}
		const open = opts.requirements.filter((r) => r.status === "draft");
		lines.push(open.length ? `Open drafts to work through with the engineer (${open.length}): ${open.map((r) => r.id).join(", ")}.` : "No open drafts: look for what is still missing, as set out above.");
		const untested = opts.requirements.filter((r) => r.status === "implemented" && (r.tests === "none" || r.tests === "partial"));
		if (untested.length) {
			const none = untested.filter((r) => r.tests === "none").length;
			lines.push(`Implemented requirements the tests do not prove (${untested.length}: ${none} with no tests, ${untested.length - none} proven in part): ${untested.map((r) => r.id).join(", ")}.`);
		}
	}
	if (seen) lines.push(...requirementsChanges(opts.requirements, seen));
	else if (opts.requirements.length) lines.push(...requirementsFullText(opts.requirements));
	if (opts.citedAttachments?.length) {
		lines.push("Attachments the requirement files cite, and where to Read them on this computer:");
		for (const a of opts.citedAttachments) lines.push(`- ${a.uri}: ${a.path ?? `can't be read here (${a.error})`}`);
	}
	if (opts.questions) lines.push(...questionsContext(opts.questions.list, opts.questions.backfill, allQuestions));
	return lines.join("\n");
}
/** A requirement's front matter in one line: id, title, status, type, priority, tests, depends_on and file. */
function indexLine(r) {
	const tests = r.status === "implemented" && r.tests ? `, tests: ${r.tests}` : "";
	return `${r.id} "${r.title}" [${r.status}${r.type ? `, ${r.type}` : ""}${r.priority ? `, ${r.priority}` : ""}${tests}]${r.dependsOn.length ? ` depends on ${r.dependsOn.join(", ")}` : ""} (${r.file})`;
}
/** One requirement file in full, for the context: its front matter in a line, then its text. */
function fileBlock(r) {
	return `===== ${indexLine(r)} =====\n${r.body.trim() || "(no text)"}`;
}
/** The requirement files changed since the session last had their text (`seen`, file to content hash), and the ones deleted. */
function requirementsChanges(requirements, seen) {
	const changed = requirements.filter((r) => seen[r.file] !== r.hash);
	const present = new Set(requirements.map((r) => r.file));
	const deleted = Object.keys(seen).filter((f) => !present.has(f));
	if (!changed.length && !deleted.length) return ["", "No requirement file changed since your last turn: the text you have of them is current."];
	const lines = ["", `Requirement files changed since your last turn (${changed.length}), in full as they are on disk now; every other file is as you last had it:`];
	for (const r of changed) lines.push("", `${seen[r.file] ? "Changed" : "New"}: ${fileBlock(r)}`);
	if (deleted.length) lines.push("", `Deleted since your last turn: ${deleted.join(", ")}.`);
	lines.push("", "===== end of the changes =====");
	return lines;
}
/** Every requirement file's text, as Kolebra read it at the start of the turn, within FULL_TEXT_LIMIT. */
function requirementsFullText(requirements, limit = FULL_TEXT_LIMIT) {
	const block = fileBlock;
	const full = requirements.reduce((n, r) => n + block(r).length, 0) <= limit ? requirements : requirements.filter((r) => r.status !== "implemented");
	const listed = requirements.filter((r) => !full.includes(r));
	const lines = ["", `The full text of the requirement files (${full.length} of ${requirements.length}), as they are on disk at the start of this turn:`];
	for (const r of full) lines.push("", block(r));
	if (listed.length) lines.push("", `Too long to include as well: the implemented requirements ${listed.map((r) => r.id).join(", ")}. Read their files when a question touches them.`);
	lines.push("", "===== end of the requirement files =====");
	return lines;
}
/**
* The message the agent gets for a turn: Kolebra's context, then what the engineer wrote. `seen` is what a resumed
* session has the requirement text of (null: send every file). A `fresh` session, started from nothing, also gets
* the conversation so far restated (when there was one) and every question with its answer.
*/
function elicitatorMessage(opts, seen, fresh) {
	const lines = ["Kolebra's context for this turn (written by Kolebra, not the engineer):", requirementsContext(opts, seen, fresh)];
	if (fresh && opts.recap.length) {
		lines.push("", `This conversation carries on from an earlier session of yours, which Kolebra closed once it had grown long. The last ${Math.min(opts.recap.length, 20)} messages of it, oldest first (the requirement files and questions above are current):`, "");
		for (const m of opts.recap.slice(-20)) lines.push(`${m.role === "user" ? "Engineer" : "You"}: ${m.text.trim().slice(0, 4e3)}`, "");
	}
	lines.push("", "The engineer says:", "", opts.text);
	return lines.join("\n");
}
/**
* One turn of the conversation: the engineer's message in, the agent's reply out, with the files it wrote. It may
* read the repository (and the project's attachments and requirements) and write only requirement files, in the
* project's requirements folder outside the repository.
*/
async function runElicitatorTurn(opts) {
	const freshText = elicitatorMessage(opts, null, true);
	const text = opts.sessionId ? elicitatorMessage(opts, opts.seenFiles ?? null, false) : freshText;
	return runChatTurn({
		cwd: opts.repoPath,
		model: opts.model,
		effort: opts.effort,
		maxTurns: opts.maxTurns,
		maxBudgetUsd: opts.maxBudgetUsd,
		sessionDir: opts.sessionDir,
		sessionId: opts.sessionId,
		sessionCostUsd: opts.sessionCostUsd,
		text,
		freshText,
		recap: opts.recap,
		systemPrompt: `${SYSTEM_PROMPT}${opts.survey ? `\n\n${SURVEY_INSTRUCTIONS}` : ""}${handoffPrompt(opts.handoff)}`,
		tools: [
			"Read",
			"Glob",
			"Grep",
			"Write",
			"Edit",
			"Bash",
			...opts.links?.length ? ["WebFetch"] : [],
			...opts.survey ? ["Agent"] : []
		],
		hooks: elicitatorHooks(opts.repoPath, opts.links ?? [], opts.readableDirs ?? [], (what) => opts.onLog(`refused: ${what.slice(0, 160)}`), {
			subagents: Boolean(opts.survey),
			questionTools: Boolean(opts.questions),
			dropTool: Boolean(opts.requirementFiles),
			requirementsDir: opts.requirementsDir,
			writableFiles: opts.survey?.commandsFile ? [opts.survey.commandsFile] : [],
			reviewChanges: Boolean(opts.questions) && !opts.survey
		}),
		namedDirs: { requirements: opts.requirementsDir },
		...opts.survey ? { agents: { "area-surveyor": surveyAreaAgent(opts.survey.areaModel) } } : {},
		...opts.questions || opts.requirementFiles ? { mcpServers: () => ({
			...opts.questions ? { [QUESTIONS_SERVER]: opts.questions.server() } : {},
			...opts.requirementFiles ? { [REQUIREMENT_FILES_SERVER]: opts.requirementFiles() } : {}
		}) } : {},
		keys: opts.keys,
		onMessage: opts.onMessage,
		signal: opts.signal,
		onText: opts.onText,
		onActivity: opts.onActivity,
		onFile: opts.onFile,
		onLog: opts.onLog,
		query: opts.query
	});
}
// src/main/history/secrets.ts
/**
* Removing secrets from what the history keeps. The history keeps everything else exactly as it was (code, emails,
* numbers, "token = getToken()"), so only what is certainly a secret is removed: the factory's own secrets (API keys,
* Jira tokens) wherever their value appears, and credentials in well-known formats.
*/
var SECRET_REMOVED = "[secret removed]";
var PATTERNS = [
	[/-----BEGIN ([A-Z ]*)PRIVATE KEY-----[\s\S]*?-----END \1PRIVATE KEY-----/g, SECRET_REMOVED],
	[/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g, SECRET_REMOVED],
	[/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, SECRET_REMOVED],
	[/\bgh[pousr]_[A-Za-z0-9]{30,}/g, SECRET_REMOVED],
	[/\bgithub_pat_[A-Za-z0-9_]{40,}/g, SECRET_REMOVED],
	[/\bglpat-[A-Za-z0-9_-]{20,}/g, SECRET_REMOVED],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, SECRET_REMOVED],
	[/\bATATT[A-Za-z0-9_=-]{40,}/g, SECRET_REMOVED],
	[/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, SECRET_REMOVED],
	[/\bAIza[0-9A-Za-z_-]{35}\b/g, SECRET_REMOVED],
	[/\b(Authorization:\s*(?:Bearer|Basic|Token)\s+)[A-Za-z0-9._~+/=-]{12,}/gi, `$1${SECRET_REMOVED}`],
	[/\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g, `$1${SECRET_REMOVED}`],
	[/\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, `$1${SECRET_REMOVED}@`]
];
/** The shortest secret value removed wherever it appears: shorter ones would match ordinary text. */
var MIN_KNOWN_SECRET = 8;
/** Removes secrets from a text: `known` values wherever they appear, then credentials in well-known formats. */
function removeSecrets(text, known = []) {
	let out = text;
	for (const value of known) if (value.length >= MIN_KNOWN_SECRET && out.includes(value)) out = out.split(value).join(SECRET_REMOVED);
	for (const [re, by] of PATTERNS) {
		re.lastIndex = 0;
		out = out.replace(re, by);
	}
	return out;
}
/** The values worth looking for: long enough, longest first so that one inside another is still found whole. */
function knownSecretValues(values) {
	const out = /* @__PURE__ */ new Set();
	for (const v of values) {
		const t = v?.trim();
		if (t && t.length >= MIN_KNOWN_SECRET) out.add(t);
	}
	return [...out].sort((a, b) => b.length - a.length);
}
// src/main/history/transcripts.ts
/** The project's transcript folder and its files are named from here. */
var TRANSCRIPTS_DIR = "transcripts";
var TranscriptStore = class {
	deps;
	now;
	constructor(deps) {
		this.deps = deps;
		this.now = deps.now ?? (() => /* @__PURE__ */ new Date());
	}
	/** Starts a transcript in the project's history (the unassigned one when `repoPath` is no project). */
	open(where, meta, links = {}) {
		const projectId = where.projectId ?? (where.repoPath ? projectAt$1(this.deps.settings(), where.repoPath)?.id ?? null : null);
		const id = randomUUID();
		const started = this.now().toISOString();
		const rel = path.posix.join(TRANSCRIPTS_DIR, started.slice(0, 7), `${id}.jsonl`);
		const file = path.join(this.deps.journal.projectDir(projectId), ...rel.split("/"));
		const secrets = knownSecretValues(this.deps.secrets?.() ?? []);
		let i = 0;
		let closed = false;
		let messages = 0;
		const sessions = [];
		let failed = false;
		const append = (line) => {
			if (failed) return;
			try {
				const full = {
					i: i++,
					ts: this.now().toISOString(),
					...line
				};
				fs.appendFileSync(file, `${JSON.stringify(scrub(full, secrets))}\n`);
			} catch (err) {
				failed = true;
				this.deps.onError?.(err);
			}
		};
		try {
			fs.mkdirSync(path.dirname(file), { recursive: true });
		} catch (err) {
			failed = true;
			this.deps.onError?.(err);
		}
		append({
			kind: "started",
			meta: {
				...meta,
				transcriptId: id,
				thinkingDisplay: THINKING_DISPLAY,
				...Object.keys(links).length ? { links } : {}
			}
		});
		this.deps.journal.record({
			projectId,
			type: "transcript.started",
			actor: "agent",
			links,
			data: {
				transcriptId: id,
				file: rel,
				...meta
			}
		});
		return {
			id,
			write: (message) => {
				if (closed || isProgress(message)) return;
				messages++;
				const session = sessionOf(message);
				if (session && !sessions.includes(session)) sessions.push(session);
				append({
					kind: "message",
					message
				});
			},
			close: (result = {}) => {
				if (closed) return;
				closed = true;
				append({
					kind: "finished",
					result
				});
				let stored = rel;
				if (!failed) try {
					fs.writeFileSync(`${file}.gz.tmp`, zlib.gzipSync(fs.readFileSync(file)));
					fs.renameSync(`${file}.gz.tmp`, `${file}.gz`);
					fs.rmSync(file);
					stored = `${rel}.gz`;
				} catch (err) {
					this.deps.onError?.(err);
				}
				this.deps.journal.record({
					projectId,
					type: "transcript.finished",
					actor: "agent",
					links: {
						...links,
						sessionId: sessions[0] ?? links.sessionId ?? null
					},
					data: {
						transcriptId: id,
						file: stored,
						agent: meta.agent,
						...meta.model ? { model: meta.model } : {},
						messages,
						sessions,
						...result
					}
				});
			}
		};
	}
};
/**
* Runs an agent with a transcript: `run` is given the function each of the session's messages goes to, and the
* transcript is closed with the agent's outcome, or its error. Without a store, just runs the agent.
*/
async function withTranscript(store, where, meta, links, run) {
	const transcript = store?.open(where, meta, links);
	try {
		const out = await run((m) => transcript?.write(m));
		transcript?.close({
			outcome: out.outcome,
			summary: out.summary,
			error: out.error ?? null,
			costUsd: out.costUsd
		});
		return out;
	} catch (err) {
		transcript?.close({
			outcome: "fail",
			error: err.message
		});
		throw err;
	}
}
/** A message that only reports progress on one that follows whole. */
function isProgress(message) {
	const m = message;
	return m?.type === "stream_event" || m?.type === "system" && m.subtype === "thinking_tokens";
}
/** The session an SDK message belongs to, when it says. */
function sessionOf(message) {
	const id = message?.session_id;
	return typeof id === "string" && id ? id : null;
}
/** A value with secrets removed from every text in it. */
function scrub(value, secrets) {
	const seen = /* @__PURE__ */ new WeakSet();
	const walk = (v) => {
		if (typeof v === "string") return removeSecrets(v, secrets);
		if (Array.isArray(v)) {
			if (seen.has(v)) return "[circular]";
			seen.add(v);
			return v.map(walk);
		}
		if (v && typeof v === "object") {
			if (seen.has(v)) return "[circular]";
			seen.add(v);
			return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
		}
		return v;
	};
	return walk(value);
}
// src/main/spend/ledger.ts
/**
* Records a charge outside a run in the spend ledger and tells the Overview. Free calls are not recorded. Never
* throws: a ledger that cannot be written must not stop the work that was paid for.
*/
function recordSpend(db, bus, charge) {
	if (!(charge.costUsd > 0)) return;
	try {
		const entry = {
			id: randomUUID(),
			ts: (/* @__PURE__ */ new Date()).toISOString(),
			inputTokens: 0,
			outputTokens: 0,
			...charge,
			repoPath: path.resolve(charge.repoPath)
		};
		db.addSpend(entry);
		bus?.emit({
			kind: "spend.updated",
			repoPath: entry.repoPath,
			entry
		});
	} catch {}
}
/** Charges grouped into lines by key, most expensive first. */
function group(items, key, line, cost, at) {
	const groups = /* @__PURE__ */ new Map();
	for (const item of items) {
		const k = key(item);
		const list = groups.get(k);
		if (list) list.push(item);
		else groups.set(k, [item]);
	}
	return [...groups.entries()].map(([k, list]) => ({
		...line(k, list),
		costUsd: list.reduce((s, t) => s + cost(t), 0),
		count: list.length,
		lastAt: list.map(at).filter((x) => Boolean(x)).sort().at(-1) ?? null
	})).sort((a, b) => b.costUsd - a.costUsd);
}
/**
* Everything a project has spent: its runs (from the runs and their steps, so nothing before the ledger is lost)
* and the ledger's charges for the rest.
*/
function projectSpend(db, repoPath, now = Date.now()) {
	const resolved = path.resolve(repoPath);
	const runs = db.listRuns().filter((r) => path.resolve(r.repoPath) === resolved);
	const ledger = db.listSpend(resolved);
	const categories = new Map(SPEND_CATEGORIES.map((c) => [c.id, {
		category: c.id,
		costUsd: 0,
		count: 0,
		lines: []
	}]));
	const steps = db.listStepCosts(runs.map((r) => r.id));
	const stepLines = group(steps, (s) => s.label, (k) => ({ label: k }), (s) => s.costUsd, (s) => s.startedAt);
	const runTotal = runs.reduce((s, r) => s + r.costUsd, 0);
	const judged = runTotal - steps.reduce((s, x) => s + x.costUsd, 0);
	if (judged > 1e-6) stepLines.push({
		label: "Jev judgments",
		costUsd: judged,
		count: 0,
		detail: "routing, sizing, read screens and gate checks",
		lastAt: null
	});
	stepLines.sort((a, b) => b.costUsd - a.costUsd);
	categories.set("runs", {
		category: "runs",
		costUsd: runTotal,
		count: runs.length,
		lines: stepLines
	});
	const titles = new Map(db.listRequirementsConversations(resolved).map((c) => [c.id, c.title]));
	for (const c of SPEND_CATEGORIES) {
		if (c.id === "runs") continue;
		const entries = ledger.filter((e) => e.category === c.id);
		if (!entries.length) continue;
		const lines = c.id === "elicitation" ? group(entries, (e) => e.refId ?? e.label, (k, list) => {
			const title = titles.get(k);
			return title !== void 0 ? { label: title } : {
				label: list[list.length - 1].label,
				detail: "deleted"
			};
		}, (e) => e.costUsd, (e) => e.ts) : c.id === "log_monitoring" ? group(entries, (e) => e.label, (k) => ({ label: k }), (e) => e.costUsd, (e) => e.ts) : group(entries, (e) => e.refId ?? e.id, (_k, list) => ({ label: list[0].label }), (e) => e.costUsd, (e) => e.ts);
		categories.set(c.id, {
			category: c.id,
			costUsd: entries.reduce((s, e) => s + e.costUsd, 0),
			count: entries.length,
			lines
		});
	}
	const byTicketRuns = /* @__PURE__ */ new Map();
	for (const r of runs) {
		if (!(r.costUsd > 0)) continue;
		const list = byTicketRuns.get(r.ticketId);
		if (list) list.push(r);
		else byTicketRuns.set(r.ticketId, [r]);
	}
	const byTicket = [...byTicketRuns.entries()].map(([ticketId, list]) => {
		const t = db.getTicket(ticketId);
		return {
			ticketId,
			key: t?.key ?? null,
			summary: t?.summary ?? "(ticket removed)",
			costUsd: list.reduce((s, r) => s + r.costUsd, 0),
			runs: list.length
		};
	}).sort((a, b) => b.costUsd - a.costUsd);
	const cutoff = (/* @__PURE__ */ new Date(now - 2592e6)).toISOString();
	const dated = [...runs.map((r) => ({
		ts: r.startedAt,
		costUsd: r.costUsd
	})), ...ledger.map((e) => ({
		ts: e.ts,
		costUsd: e.costUsd
	}))].filter((x) => x.costUsd > 0);
	const ordered = SPEND_CATEGORIES.map((c) => categories.get(c.id));
	return {
		repoPath: resolved,
		totalUsd: ordered.reduce((s, c) => s + c.costUsd, 0),
		last30DaysUsd: dated.filter((x) => x.ts >= cutoff).reduce((s, x) => s + x.costUsd, 0),
		inputTokens: runs.reduce((s, r) => s + r.inputTokens, 0) + ledger.reduce((s, e) => s + e.inputTokens, 0),
		outputTokens: runs.reduce((s, r) => s + r.outputTokens, 0) + ledger.reduce((s, e) => s + e.outputTokens, 0),
		since: dated.map((x) => x.ts).sort()[0] ?? null,
		categories: ordered,
		byTicket
	};
}
// src/shared/attachmentMappings.ts
/**
* Where a project's attachment addresses lead. Requirement files and tickets cite an attachment as
* attachment://<project>/<file>, never by where it is kept; a project's settings may map an address prefix to a
* folder on this computer or to a web address (a file server's, once there is one). The mappings are part of
* Kolebra's own settings: nothing about them is written into the project's repository.
*/
var ATTACHMENT_SCHEME = "attachment://";
function isWebTarget(target) {
	return /^https?:\/\//i.test(target.trim());
}
/** A folder on this computer: a file:// address, a path from the home folder, or a full path. */
function isFolderTarget(target) {
	const t = target.trim();
	return t.startsWith("file://") || t.startsWith("~/") || t.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(t);
}
/** The mappings that can be used, and what is wrong with the rest, for the person to fix. */
function checkMappings(record) {
	const mappings = [];
	const problems = [];
	for (const [prefix, target] of Object.entries(record ?? {})) if (!prefix.startsWith("attachment://")) problems.push(`"${prefix}" is not an ${ATTACHMENT_SCHEME} address.`);
	else if (typeof target !== "string" || !target.trim()) problems.push(`"${prefix}" maps to nothing.`);
	else if (!isWebTarget(target) && !isFolderTarget(target)) problems.push(`"${prefix}" must map to an https:// address, a file:// address or a full path.`);
	else mappings.push({
		prefix,
		target: target.trim()
	});
	return {
		mappings,
		problems
	};
}
// src/main/requirements/uriMappings.ts
/** Attachment addresses as they appear in text: up to whitespace or the characters that end a Markdown link. */
var URI_PATTERN = /attachment:\/\/[^\s)\]>"'`<]+/g;
function attachmentUri(key) {
	return `${ATTACHMENT_SCHEME}${key}`;
}
/** The store key an attachment address names, or null when it isn't one. */
function keyOf(uri) {
	if (!uri.startsWith("attachment://")) return null;
	const key = decodeURI(uri.slice(ATTACHMENT_SCHEME.length)).replace(/[.,;:!?]+$/, "");
	return key && !key.split("/").some((p) => p === ".." || p === ".") ? key : null;
}
/** Every attachment address in the texts, once each, in order of appearance. */
function findAttachmentUris(...texts) {
	const out = /* @__PURE__ */ new Set();
	for (const t of texts) for (const m of (t ?? "").matchAll(URI_PATTERN)) out.add(m[0].replace(/[.,;:!?]+$/, ""));
	return [...out];
}
/** A project's mappings, as its settings hold them, by where they lead. Ones that can't be used are left out. */
function splitMappings(record) {
	const { mappings } = checkMappings(record);
	return {
		folders: mappings.filter((m) => !isWebTarget(m.target)),
		web: mappings.filter((m) => isWebTarget(m.target))
	};
}
/** Where the longest matching prefix sends the address, or null when none matches. */
function mapUri(uri, mappings) {
	const best = mappings.filter((m) => uri.startsWith(m.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0];
	if (!best) return null;
	const rest = uri.slice(best.prefix.length);
	if (isWebTarget(best.target)) return joinUrl(best.target, rest);
	return path.join(localPath(best.target), ...decodeURI(rest).replace(/^\/+/, "").split("/"));
}
/**
* Turns attachment addresses into files this computer can read (downloading those only a file server has into a
* cache), into what a person can open, and into web addresses for tickets people read outside the factory.
*/
var AttachmentResolver = class {
	store;
	cacheDir;
	mappingsOf;
	fetchImpl;
	constructor(store, cacheDir, mappingsOf = () => null, fetchImpl = fetch) {
		this.store = store;
		this.cacheDir = cacheDir;
		this.mappingsOf = mappingsOf;
		this.fetchImpl = fetchImpl;
	}
	/** Where the address leads for this computer, before fetching anything: a file path, a web address, or null. */
	async locate(repoPath, uri) {
		const key = keyOf(uri);
		if (!key) return null;
		const mappings = splitMappings(this.mappingsOf(repoPath));
		const folder = mapUri(uri, mappings.folders);
		if (folder) return { path: folder };
		const stored = await this.store.localPath(key).catch(() => null);
		if (stored && fs.existsSync(stored)) return { path: stored };
		const web = mapUri(uri, mappings.web);
		return web ? { url: web } : null;
	}
	/** A file on this computer to read the attachment from, downloading it into the cache when only a web address has it. */
	async readable(repoPath, uri, signal) {
		const where = await this.locate(repoPath, uri);
		if (!where) return {
			uri,
			path: null,
			error: "not on this computer, and the project's attachment addresses map it nowhere"
		};
		if ("path" in where) return fs.existsSync(where.path) ? {
			uri,
			path: where.path,
			error: null
		} : {
			uri,
			path: null,
			error: `mapped to ${where.path}, which does not exist`
		};
		try {
			return {
				uri,
				path: await this.download(where.url, signal),
				error: null
			};
		} catch (err) {
			return {
				uri,
				path: null,
				error: `could not fetch ${where.url}: ${err.message}`
			};
		}
	}
	/** What a person opens: a file path or a web address. */
	async openable(repoPath, uri) {
		const where = await this.locate(repoPath, uri);
		return where ? "path" in where ? where.path : where.url : null;
	}
	/** Every attachment address in the texts, resolved for reading, at most `max`. */
	async table(repoPath, texts, opts = {}) {
		const uris = findAttachmentUris(...texts).slice(0, opts.max ?? 40);
		return Promise.all(uris.map((u) => this.readable(repoPath, u, opts.signal)));
	}
	/**
	* The text with each attachment address followed by its web address, where the project's mappings give one: for
	* tickets written where people read them outside the factory. Local paths are never written there.
	*/
	publicize(repoPath, text) {
		const { web: mappings } = splitMappings(this.mappingsOf(repoPath));
		return text.replace(URI_PATTERN, (match) => {
			const uri = match.replace(/[.,;:!?]+$/, "");
			const web = mapUri(uri, mappings);
			return web ? `${uri} (${web})${match.slice(uri.length)}` : match;
		});
	}
	/** The folders on this computer the attachments of a repository can be read from: the store's, the cache, and mapped folders. */
	readableDirs(repoPath, project) {
		const mapped = splitMappings(this.mappingsOf(repoPath)).folders.map((m) => localPath(m.target));
		return [
			this.store.readableDir(project),
			path.resolve(this.cacheDir()),
			...mapped
		];
	}
	/** The file at a web address, kept in the cache by its address: attachments never change, so a copy is good forever. */
	async download(url, signal) {
		const name = path.basename(new URL(url).pathname) || "attachment";
		const dir = path.join(this.cacheDir(), createHash("sha256").update(url).digest("hex").slice(0, 24));
		const target = path.join(dir, decodeURIComponent(name));
		if (fs.existsSync(target)) return target;
		const res = await this.fetchImpl(url, { signal: signal ?? AbortSignal.timeout(6e4) });
		if (!res.ok) throw new Error(`the server answered ${res.status}`);
		const bytes = Buffer.from(await res.arrayBuffer());
		if (bytes.length > 104857600) throw new Error("it is too large");
		fs.mkdirSync(dir, { recursive: true });
		const partial = `${target}.part`;
		fs.writeFileSync(partial, bytes);
		fs.renameSync(partial, target);
		return target;
	}
};
function localPath(target) {
	const t = target.trim();
	if (t.startsWith("file://")) return decodeURI(new URL(t).pathname);
	if (t.startsWith("~/")) return path.join(os.homedir(), t.slice(2));
	return t;
}
/** The address with the rest of the key appended, each part encoded. */
function joinUrl(base, rest) {
	const parts = decodeURI(rest).replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
	return `${base}${base.endsWith("/") || !parts ? "" : "/"}${parts}`;
}
// src/main/requirements/attachments.ts
var run = promisify(execFile);
/** What the agent can look at, by extension. Its Read tool shows it images and PDFs, and reads text. */
var KINDS = {
	png: "image",
	jpg: "image",
	jpeg: "image",
	gif: "image",
	webp: "image",
	pdf: "pdf",
	mp4: "video",
	mov: "video",
	m4v: "video",
	webm: "video",
	mkv: "video",
	avi: "video",
	md: "text",
	markdown: "text",
	txt: "text",
	csv: "text",
	json: "text",
	yaml: "text",
	yml: "text",
	html: "text",
	xml: "text",
	svg: "text"
};
/** Extensions of formats the agent can't open, and what to send instead. */
var CONVERT = {
	heic: "a PNG or JPEG",
	heif: "a PNG or JPEG",
	tif: "a PNG",
	tiff: "a PNG",
	bmp: "a PNG",
	psd: "a PNG export",
	ai: "a PDF or PNG export",
	sketch: "a PNG or PDF export, or a link",
	fig: "a PNG or PDF export, or a link to the Figma file",
	xd: "a PNG or PDF export, or a link",
	doc: "a PDF",
	docx: "a PDF",
	ppt: "a PDF",
	pptx: "a PDF",
	key: "a PDF",
	pages: "a PDF",
	xls: "a CSV",
	xlsx: "a CSV",
	numbers: "a CSV"
};
/** At most this many frames are taken from a video: enough to follow a screen recording, few enough to look at. */
var MAX_FRAMES = 12;
/** The store as a folder on this computer: <folder>/<project>/<file>, with a video's frames in <file>.frames/. */
var LocalAttachmentStore = class {
	root;
	constructor(root) {
		this.root = root;
	}
	async put(project, name, from) {
		const space = safeSegment(project);
		const dir = path.join(this.root(), space);
		fs.mkdirSync(dir, { recursive: true });
		const file = freeName(dir, safeName(name));
		const target = path.join(dir, file);
		if ("path" in from) fs.copyFileSync(from.path, target);
		else fs.writeFileSync(target, from.bytes);
		return {
			key: `${space}/${file}`,
			size: fs.statSync(target).size
		};
	}
	async putAt(key, from) {
		const target = this.resolve(key);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(from.path, target);
	}
	async localPath(key) {
		return this.resolve(key);
	}
	readableDir(project) {
		return path.join(path.resolve(this.root()), safeSegment(project));
	}
	/** The key's path inside the folder; a key that would lead out of it is refused. */
	resolve(key) {
		const root = path.resolve(this.root());
		const full = path.resolve(root, key);
		if (!full.startsWith(root + path.sep)) throw new Error(`"${key}" is not an attachment.`);
		return full;
	}
};
/** A project's space in the store: its key when it has one (SHOP), otherwise its folder's name. */
function projectSpace(repoPath, projectKey) {
	return safeSegment(projectKey?.trim() || path.basename(path.resolve(repoPath)));
}
function safeSegment(s) {
	return s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || "project";
}
function kindOf(name) {
	return KINDS[path.extname(name).slice(1).toLowerCase()] ?? "other";
}
/** A file name safe on every system, keeping the extension: "Checkout flow (v2).png" becomes "Checkout-flow-v2.png". */
function safeName(name) {
	const base = path.basename(name.trim()) || "attachment";
	const rawExt = path.extname(base) || (/^\.[^.]+$/.test(base) ? base : "");
	const ext = rawExt.toLowerCase().replace(/[^a-z0-9.]/g, "");
	return `${base.slice(0, base.length - rawExt.length).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || "attachment"}${ext}`;
}
/** A name not taken yet in the folder: "mock.png", then "mock-2.png", "mock-3.png", ... */
function freeName(dir, name) {
	const ext = path.extname(name);
	const stem = name.slice(0, name.length - ext.length);
	let candidate = name;
	for (let n = 2; fs.existsSync(path.join(dir, candidate)) || fs.existsSync(path.join(dir, `${candidate}.frames`)); n++) candidate = `${stem}-${n}${ext}`;
	return candidate;
}
/** The link's address when it is one the agent may fetch: http or https. */
function linkUrl(raw) {
	let url;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new Error(`"${raw}" is not a link. Give the whole address, starting with https://.`);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`"${raw}" is not a web link. Only http and https links can be attached.`);
	return url.toString();
}
/**
* Checks every attachment first (so nothing is saved when one is wrong), then saves the files in the project's space
* of the store, taking frames from videos. Links are kept as they are.
*/
async function saveAttachments(store, project, inputs, opts = {}) {
	if (!inputs.length) return [];
	const checked = inputs.map((input) => {
		if (input.kind === "link") return {
			input,
			url: linkUrl(input.url),
			bytes: null,
			source: null
		};
		const name = input.name?.trim() || (input.path ? path.basename(input.path) : "");
		if (!name) throw new Error("An attached file has no name.");
		if (input.path) {
			if (!path.isAbsolute(input.path)) throw new Error(`${name}: give the file's full path.`);
			let stat;
			try {
				stat = fs.statSync(input.path);
			} catch {
				throw new Error(`${name}: there is no file at ${input.path}.`);
			}
			if (!stat.isFile()) throw new Error(`${name}: ${input.path} is not a file.`);
			if (stat.size > 52428800) throw new Error(`${name} is ${mb(stat.size)}; files up to ${mb(MAX_ATTACHMENT_BYTES)} can be attached. Send a shorter or smaller version.`);
			return {
				input: {
					...input,
					name
				},
				url: null,
				bytes: null,
				source: input.path
			};
		}
		if (typeof input.data !== "string" || !input.data) throw new Error(`${name}: send the file's path or its content.`);
		const bytes = Buffer.from(input.data, "base64");
		if (!bytes.length) throw new Error(`${name} is empty.`);
		if (bytes.length > 52428800) throw new Error(`${name} is ${mb(bytes.length)}; files up to ${mb(MAX_ATTACHMENT_BYTES)} can be attached.`);
		return {
			input: {
				...input,
				name
			},
			url: null,
			bytes,
			source: null
		};
	});
	const tools = opts.ffmpeg === void 0 ? findFfmpeg() : opts.ffmpeg;
	const out = [];
	for (const c of checked) {
		if (c.input.kind === "link") {
			out.push({
				kind: "link",
				name: c.input.title?.trim() || c.url,
				key: null,
				location: null,
				url: c.url,
				size: null,
				frames: [],
				note: null
			});
			continue;
		}
		const { key, size } = await store.put(project, c.input.name, c.source ? { path: c.source } : { bytes: c.bytes });
		const kind = kindOf(key);
		const attachment = {
			kind,
			name: c.input.name,
			key,
			location: attachmentUri(key),
			url: null,
			size,
			frames: [],
			note: null
		};
		if (kind === "video") {
			if (!tools) attachment.note = "No frames could be taken from this video: ffmpeg is not installed on this computer (brew install ffmpeg). Describe what it shows instead.";
			else try {
				attachment.frames = await takeFrames(tools, store, key);
				if (!attachment.frames.length) attachment.note = "No frames could be taken from this video.";
			} catch (err) {
				attachment.note = `No frames could be taken from this video: ${err.message.split("\n")[0].slice(0, 200)}`;
			}
		} else if (kind === "other") {
			const ext = path.extname(key).slice(1).toLowerCase();
			attachment.note = CONVERT[ext] ? `This format can't be opened here; send it as ${CONVERT[ext]}.` : "This format can't be opened here; it is kept for reference.";
		}
		out.push(attachment);
	}
	return out;
}
/** Evenly spaced frames across the video, at most 1280 pixels wide, saved beside it as <key>.frames/frame-NN.jpg. Returns their keys. */
async function takeFrames(tools, store, key) {
	const video = await store.localPath(key);
	const probe = await run(tools.ffprobe, [
		"-v",
		"error",
		"-show_entries",
		"format=duration",
		"-of",
		"default=noprint_wrappers=1:nokey=1",
		video
	], { timeout: 3e4 });
	const duration = Number.parseFloat(probe.stdout.trim());
	if (!Number.isFinite(duration) || duration <= 0) throw new Error("its length could not be read");
	const count = Math.max(1, Math.min(MAX_FRAMES, Math.max(4, Math.round(duration / 5))));
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "factory-frames-"));
	try {
		await run(tools.ffmpeg, [
			"-v",
			"error",
			"-y",
			"-i",
			video,
			"-vf",
			`fps=${count}/${duration.toFixed(3)},scale='min(1280,iw)':-2`,
			"-frames:v",
			String(count),
			"-q:v",
			"4",
			path.join(work, "frame-%02d.jpg")
		], { timeout: 12e4 });
		const keys = [];
		for (const f of fs.readdirSync(work).filter((x) => x.endsWith(".jpg")).sort()) {
			const frameKey = `${key}.frames/${f}`;
			await store.putAt(frameKey, { path: path.join(work, f) });
			keys.push(frameKey);
		}
		return keys;
	} finally {
		fs.rmSync(work, {
			recursive: true,
			force: true
		});
	}
}
/** ffmpeg and ffprobe: the app's own copies, else on the PATH or where Homebrew and the usual installers put them (an app opened from the Finder has a short PATH). */
function findFfmpeg() {
	const resources = process.resourcesPath;
	const dirs = [
		...resources ? [path.join(resources, "ffmpeg")] : [],
		...(process.env.PATH ?? "").split(path.delimiter),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		"/usr/bin"
	].filter(Boolean);
	const find = (name) => {
		for (const d of dirs) {
			const p = path.join(d, process.platform === "win32" ? `${name}.exe` : name);
			if (fs.existsSync(p)) return p;
		}
		return null;
	};
	const ffmpeg = find("ffmpeg");
	const ffprobe = find("ffprobe");
	return ffmpeg && ffprobe ? {
		ffmpeg,
		ffprobe
	} : null;
}
/**
* The message as the agent gets it: what the person wrote, then what came with it and how to look at each one.
* Without attachments, just what they wrote.
*/
async function withAttachments(text, attachments, store) {
	if (!attachments.length) return text;
	const lines = [
		text.trim() || "(No message; just the attachments below.)",
		"",
		"Attached with this message:"
	];
	for (const a of attachments) lines.push(`- ${await describeAttachment(a, store)}`);
	lines.push("", "Look at each attachment before you reply (Read the files and frames; WebFetch a link when it is a public page), say briefly what you take from it, and record it under \"## Designs and references\" in the requirement files it informs, by the location given.");
	return lines.join("\n");
}
async function describeAttachment(a, store) {
	if (a.kind === "link") return `Link: ${a.url}${a.name !== a.url ? ` ("${a.name}")` : ""}`;
	const local = a.key ? await store.localPath(a.key).catch(() => null) : null;
	const cite = a.location ? ` Cite it as ${a.location}.` : "";
	const where = `${local ?? a.location} (${a.name})`;
	switch (a.kind) {
		case "image": return `Image ${where}: Read it to see it.${cite}`;
		case "pdf": return `PDF ${where}: Read it to see it.${cite}`;
		case "text": return `Text file ${where}: Read it.${cite}`;
		case "video": {
			if (!a.frames.length) return `Video ${where}. ${a.note ?? "You can't watch it."} Ask the engineer what it shows.${cite}`;
			const frames = await Promise.all(a.frames.map((f) => store.localPath(f).catch(() => f)));
			return `Video ${where}. You can't watch a video, so ${a.frames.length} still frames were taken from it, evenly spaced: ${frames.join(", ")}. Read them in order.${cite}`;
		}
		default: return `File ${where}. ${a.note ?? "It can't be opened here."}${cite}`;
	}
}
function mb(bytes) {
	return `${(bytes / 1024 / 1024).toFixed(bytes < 10485760 ? 1 : 0)} MB`;
}
var PREVIEW_TYPES = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp"
};
/** An attached image or video frame as a data: address for the page to show: only images up to 10 MB; null otherwise. */
async function readAttachmentPreview(store, key) {
	const type = PREVIEW_TYPES[path.extname(key).slice(1).toLowerCase()];
	if (!type) return null;
	try {
		const full = await store.localPath(key);
		const stat = fs.statSync(full);
		if (!stat.isFile() || stat.size > 10485760) return null;
		return `data:${type};base64,${fs.readFileSync(full).toString("base64")}`;
	} catch {
		return null;
	}
}
// src/main/requirements/location.ts
/** The project's requirements folder, made (and filled from the repository's old folder, once) if it isn't there. */
function requirementsFolder(loc, repoPath) {
	const project = projectAt$1(loc.settings(), repoPath);
	if (!project?.id) throw new Error(`${repoPath} is not one of Kolebra's projects.`);
	const dir = path.join(loc.projectsRoot(), project.id, "requirements");
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
		importRepositoryRequirements(project.repoPath, dir);
	}
	return dir;
}
/**
* Copies the requirement files a repository holds from before (docs/requirements, its index left out) into the
* project's requirements folder. Returns the names copied.
*/
function importRepositoryRequirements(repoPath, dir) {
	const old = path.join(repoPath, REQUIREMENTS_DIR);
	if (!fs.existsSync(old) || !fs.statSync(old).isDirectory()) return [];
	const copied = [];
	for (const name of fs.readdirSync(old).sort()) {
		if (name.startsWith(".") || name === "README.md" || !/\.(md|markdown)$/i.test(name)) continue;
		const from = path.join(old, name);
		if (!fs.statSync(from).isFile() || fs.existsSync(path.join(dir, name))) continue;
		fs.copyFileSync(from, path.join(dir, name));
		copied.push(name);
	}
	return copied;
}
// src/main/requirements/share.ts
function conversationMarkdown(input, opts) {
	const at = input.at ?? /* @__PURE__ */ new Date();
	const { conversation, messages } = input;
	const out = [];
	out.push(`# ${conversation.title}`, "");
	out.push(`A requirements conversation about **${input.projectName}**, shared from Kolebra on ${fmtDate(at)}.`);
	out.push(`Started ${fmtDate(new Date(conversation.createdAt))}${conversation.startedBy ? ` by ${conversation.startedBy}` : ""}; last activity ${fmtDate(new Date(conversation.updatedAt))}.`);
	const requirements = opts.includeRequirements ? input.snapshot?.requirements ?? [] : null;
	const questions = input.questions ?? [];
	if (questions.length) out.push(`The agent's questions, and where each stood when it was shared, follow the conversation (${count(questions.length, "question")}).`);
	if (requirements) out.push(`The project's requirements as they were when it was shared follow the conversation (${count(requirements.length, "requirement")}).`);
	out.push("", "## Conversation", "");
	const shown = messages.filter((m) => !m.pending && (m.text.trim() || m.attachments?.length || m.files.length));
	if (!shown.length) out.push("_No messages yet._", "");
	for (const m of shown) {
		const who = m.role === "agent" ? "Requirements Elicitator Agent" : m.author ?? "Engineer";
		out.push(`### ${who} · ${fmtDate(new Date(m.ts))}`, "");
		if (m.text.trim()) out.push(demoteHeadings(m.text.trim(), 3), "");
		const attachments = m.attachments ?? [];
		if (attachments.length) {
			out.push("Attached:");
			for (const a of attachments) out.push(a.url ? `- [${a.name}](${a.url})` : `- ${a.name} (file, not included)`);
			out.push("");
		}
		if (m.files.length) out.push(`Wrote ${m.files.map((f) => `\`${f.split("/").pop()}\``).join(", ")}.`, "");
		if (m.error && m.error !== "stopped") out.push(`_The reply ended with an error: ${m.error}_`, "");
	}
	if (questions.length) out.push(...questionsSection(questions));
	if (requirements) {
		out.push("## Requirements", "");
		if (!requirements.length) out.push("_The project has no requirements yet._", "");
		else {
			const by = (s) => requirements.filter((r) => r.status === s).length;
			out.push(`${count(requirements.length, "requirement")}: ${by("ready")} ready, ${by("draft")} draft${by("implemented") ? `, ${by("implemented")} implemented` : ""}.`, "");
			for (const r of requirements) out.push(...requirementSection(r));
		}
	}
	return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
/**
* The questions as a numbered list in the order asked, each with where it stood when shared: open, answered (with
* the answer) or dropped (with why).
*/
function questionsSection(questions) {
	const by = (s) => questions.filter((q) => q.status === s).length;
	const out = [
		"## Questions",
		"",
		`${count(questions.length, "question")} asked: ${by("open")} open, ${by("answered")} answered${by("dropped") ? `, ${by("dropped")} dropped` : ""}.`,
		""
	];
	const indent = (text) => text.trim().replace(/\n/g, "\n   ");
	for (const q of questions) {
		const status = q.status === "open" ? "Open" : q.status === "answered" ? "Answered" : "Dropped";
		const about = q.requirementIds.length ? ` (${q.requirementIds.join(", ")})` : "";
		out.push(`${q.number}. **${status}**${about}: ${indent(q.text)}`);
		if (q.recommendation) out.push(`   Recommended: ${indent(q.recommendation)}`);
		if (q.answer) {
			const label = q.status === "dropped" ? "Why it was dropped" : q.answeredBy === "engineer" ? "Answer" : "Answer, as the agent recorded it";
			out.push(`   ${label}: ${indent(q.answer)}`);
		}
	}
	out.push("");
	return out;
}
function requirementSection(r) {
	const facts = [
		`Status: ${r.status}`,
		r.type ? `Type: ${r.type}` : null,
		r.priority ? `Priority: ${r.priority}` : null,
		r.dependsOn.length ? `Depends on: ${r.dependsOn.join(", ")}` : null,
		r.ticket ? `Ticket: ${r.ticket.url ? `[${r.ticket.key}](${r.ticket.url})` : r.ticket.key}${r.ticket.stale ? " (the requirement changed since)" : ""}` : null,
		r.testTicket ? `Test ticket: ${r.testTicket.url ? `[${r.testTicket.key}](${r.testTicket.url})` : r.testTicket.key}` : null,
		r.status === "implemented" && r.tests ? `Tests: ${testsLabel(r.tests)}` : null
	].filter(Boolean);
	const body = r.body.replace(/^#\s+.*\n+/, "").trim();
	return [
		`### ${r.id} · ${r.title}`,
		"",
		facts.join(" · "),
		"",
		body ? demoteHeadings(body, 3) : "_(empty)_",
		""
	];
}
/** Moves Markdown headings down so they nest under the section they are shown in, never past level six. */
function demoteHeadings(text, by) {
	let fence = false;
	return text.split("\n").map((line) => {
		if (/^\s*(```|~~~)/.test(line)) fence = !fence;
		if (fence) return line;
		const m = /^(#{1,6})(\s.*)$/.exec(line);
		return m ? `${"#".repeat(Math.min(6, m[1].length + by))}${m[2]}` : line;
	}).join("\n");
}
/** A file name for the shared conversation: the project key or folder and the conversation's title. */
function shareFileName(projectKey, title) {
	const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
	return `${[slug(projectKey), slug(title) || "conversation"].filter(Boolean).join("-")}.md`;
}
function count(n, word) {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}
function fmtDate(d) {
	if (Number.isNaN(d.getTime())) return "an unknown date";
	return d.toLocaleString("en-GB", {
		day: "numeric",
		month: "long",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit"
	});
}
// src/main/requirements/repoCode.ts
/**
* Whether a project has any code yet. A project made on the Projects page starts with a README alone, and its
* requirements and other documents add nothing a coding agent could follow as a convention. Until code lands on the
* default branch, nothing fixes the language or framework, so the agents must settle it before anything else.
*/
/** Files a project can hold before it has any code: documents, licences and git's own settings. */
function isNonCodeFile(file) {
	const normalized = file.replace(/\\/g, "/");
	if (normalized.startsWith("docs/")) return true;
	const base = path.posix.basename(normalized);
	if (/\.(md|markdown|txt|rst)$/i.test(base)) return true;
	if (/^(LICENSE|LICENCE|COPYING|NOTICE|AUTHORS)(\..*)?$/i.test(base)) return true;
	return [
		".gitignore",
		".gitattributes",
		".editorconfig"
	].includes(base);
}
/**
* Whether the repository's default branch holds code: any committed file that isn't a document. False for a
* repository with no commits. Null when it can't be told (the folder is not a git repository).
*/
async function defaultBranchHasCode(repoPath, defaultBranch) {
	if ((await git(repoPath, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true })).code !== 0) return null;
	if ((await git(repoPath, [
		"rev-parse",
		"--verify",
		"--quiet",
		"HEAD^{commit}"
	], { allowFailure: true })).code !== 0) return false;
	const branch = defaultBranch?.trim();
	const listed = await git(repoPath, [
		"ls-tree",
		"-r",
		"--name-only",
		"-z",
		(branch ? (await git(repoPath, [
			"rev-parse",
			"--verify",
			"--quiet",
			`refs/heads/${branch}^{commit}`
		], { allowFailure: true })).code === 0 : false) ? `refs/heads/${branch}` : "HEAD"
	], { allowFailure: true });
	if (listed.code !== 0) return null;
	return listed.stdout.split("\0").some((f) => f && !isNonCodeFile(f));
}
// src/main/sandbox/setup.ts
/** The command that installs a checkout's dependencies: the configured one, else one worked out from its lockfile. */
function setupCommandFor(dir, configured) {
	if (configured.trim()) return configured.trim();
	const has = (f) => fs.existsSync(path.join(dir, f));
	if (has("pnpm-lock.yaml")) return "pnpm install --frozen-lockfile";
	if (has("yarn.lock")) return "yarn install --frozen-lockfile";
	if (has("bun.lock") || has("bun.lockb")) return "bun install --frozen-lockfile";
	if (has("package-lock.json") || has("npm-shrinkwrap.json")) return "npm ci";
	if (has("package.json")) return "npm install";
	if (has("Gemfile.lock")) return "bundle install";
	return null;
}
// src/main/projects/commands.ts
/** The repository's files as a folder holds them. */
function folderFiles(dir) {
	let listed = null;
	return {
		read: (f) => {
			try {
				return fs.readFileSync(path.join(dir, f), "utf8");
			} catch {
				return null;
			}
		},
		has: (f) => fs.existsSync(path.join(dir, f)),
		list: () => {
			if (listed) return listed;
			const out = [];
			const walk = (rel, depth) => {
				if (depth > 6 || out.length > 2e4) return;
				let entries = [];
				try {
					entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
				} catch {
					return;
				}
				for (const e of entries) {
					if (e.name === "node_modules" || e.name === ".git" || e.name.startsWith(".venv")) continue;
					const p = rel ? `${rel}/${e.name}` : e.name;
					if (e.isDirectory()) walk(p, depth + 1);
					else out.push(p);
				}
			};
			walk("", 0);
			return listed = out;
		}
	};
}
/** The repository's files at `ref` (a branch or commit), read from git without checking anything out. */
function gitFiles(repoPath, ref) {
	let listed = null;
	const run = (args) => execFileSync("git", args, {
		cwd: repoPath,
		encoding: "utf8",
		maxBuffer: 67108864,
		stdio: [
			"ignore",
			"pipe",
			"ignore"
		]
	});
	const list = () => {
		if (listed) return listed;
		try {
			listed = run([
				"ls-tree",
				"-r",
				"--name-only",
				ref
			]).split("\n").filter(Boolean);
		} catch {
			listed = [];
		}
		return listed;
	};
	return {
		read: (f) => {
			try {
				return run(["show", `${ref}:${f}`]);
			} catch {
				return null;
			}
		},
		has: (f) => new Set(list()).has(f),
		list
	};
}
/** npm's placeholder test script, which only fails. */
var NPM_PLACEHOLDER_TEST = /no test specified/i;
/** What a JavaScript project runs a package's binary with, by its lockfile. */
function packageManager(files) {
	if (files.has("pnpm-lock.yaml")) return {
		run: (s) => `pnpm run ${s}`,
		exec: "pnpm exec"
	};
	if (files.has("yarn.lock")) return {
		run: (s) => `yarn ${s}`,
		exec: "yarn"
	};
	if (files.has("bun.lock") || files.has("bun.lockb")) return {
		run: (s) => `bun run ${s}`,
		exec: "bunx"
	};
	return {
		run: (s) => s === "test" ? "npm test" : `npm run ${s}`,
		exec: "npx"
	};
}
/** The install command, from the lockfile or project file. */
function detectSetup(files) {
	if (files.has("pnpm-lock.yaml")) return {
		command: "pnpm install --frozen-lockfile",
		from: "pnpm-lock.yaml"
	};
	if (files.has("yarn.lock")) return {
		command: "yarn install --frozen-lockfile",
		from: "yarn.lock"
	};
	if (files.has("bun.lock") || files.has("bun.lockb")) return {
		command: "bun install --frozen-lockfile",
		from: "bun.lock"
	};
	if (files.has("package-lock.json") || files.has("npm-shrinkwrap.json")) return {
		command: "npm ci",
		from: "package-lock.json"
	};
	if (files.has("package.json")) return {
		command: "npm install",
		from: "package.json"
	};
	if (files.has("uv.lock")) return {
		command: "uv sync",
		from: "uv.lock"
	};
	if (files.has("poetry.lock")) return {
		command: "poetry install",
		from: "poetry.lock"
	};
	if (files.has("requirements-dev.txt")) return {
		command: "pip install -r requirements-dev.txt",
		from: "requirements-dev.txt"
	};
	if (files.has("requirements.txt")) return {
		command: "pip install -r requirements.txt",
		from: "requirements.txt"
	};
	if (files.has("Gemfile.lock")) return {
		command: "bundle install",
		from: "Gemfile.lock"
	};
	if (files.has("go.mod")) return {
		command: "go mod download",
		from: "go.mod"
	};
	if (files.has("Cargo.toml")) return {
		command: "cargo fetch",
		from: "Cargo.toml"
	};
}
/** The JavaScript test runner a package uses: from its test script first, then its dependencies. */
function jsTestRunner(pkg) {
	const script = pkg.scripts?.test ?? "";
	for (const r of [
		"vitest",
		"jest",
		"mocha"
	]) if (new RegExp(`(^|[\\s/])${r}(\\s|$)`).test(script)) return r;
	const deps = {
		...pkg.dependencies,
		...pkg.devDependencies
	};
	if (deps.vitest) return "vitest";
	if (deps.jest || deps["babel-jest"] || deps["ts-jest"]) return "jest";
	if (deps.mocha) return "mocha";
	return null;
}
/** Make targets the Makefile defines. */
function makeTargets(files) {
	const text = files.read("Makefile") ?? "";
	return new Set([...text.matchAll(/^([A-Za-z0-9_.-]+)\s*:(?!=)/gm)].map((m) => m[1]));
}
/** Works the project's commands out from its files. A command the repository gives no sign of is left out. */
function detectCommands(files) {
	const out = {};
	const setup = detectSetup(files);
	if (setup) out.setup = setup;
	const pkgText = files.read("package.json");
	if (pkgText) {
		let pkg = {};
		try {
			pkg = JSON.parse(pkgText);
		} catch {
			pkg = {};
		}
		const pm = packageManager(files);
		const scripts = pkg.scripts ?? {};
		out.scripts = Object.keys(scripts);
		out.packages = Object.keys({
			...pkg.dependencies,
			...pkg.devDependencies
		});
		const script = (name) => scripts[name]?.trim() ? name : null;
		if (script("test") && !NPM_PLACEHOLDER_TEST.test(scripts.test)) out.test = {
			command: pm.run("test"),
			from: "package.json script \"test\""
		};
		const lint = script("lint");
		if (lint) out.lint = {
			command: pm.run(lint),
			from: "package.json script \"lint\""
		};
		const build = script("build") ?? script("typecheck") ?? script("type-check");
		if (build) out.ci = {
			command: pm.run(build),
			from: `package.json script "${build}"`
		};
		const runner = jsTestRunner(pkg);
		if (runner === "vitest") out.testFile = {
			command: `${pm.exec} vitest run {file}`,
			from: "Vitest in package.json"
		};
		if (runner === "jest") out.testFile = {
			command: `${pm.exec} jest --ci {file}`,
			from: "Jest in package.json"
		};
		if (runner === "mocha") out.testFile = {
			command: `${pm.exec} mocha {file}`,
			from: "Mocha in package.json"
		};
		if (!out.test && runner) out.test = {
			command: runner === "vitest" ? `${pm.exec} vitest run` : runner === "jest" ? `${pm.exec} jest --ci` : `${pm.exec} mocha`,
			from: `${runner === "vitest" ? "Vitest" : runner === "jest" ? "Jest" : "Mocha"} in package.json`
		};
	}
	const pyproject = files.read("pyproject.toml") ?? "";
	if ((files.has("pytest.ini") || /\[tool\.pytest/.test(pyproject) || /\bpytest\b/.test(pyproject) || /\[tool:pytest\]/.test(files.read("setup.cfg") ?? "") || /\bpytest\b/i.test(files.read("requirements-dev.txt") ?? "") || (files.has("pyproject.toml") || files.has("setup.py") || files.has("requirements.txt")) && files.list().some((f) => /(^|\/)test_[^/]*\.py$|_test\.py$/.test(f))) && !out.test) {
		out.test = {
			command: "pytest",
			from: "pytest in the Python project files"
		};
		out.testFile = {
			command: "pytest {file}",
			from: "pytest in the Python project files"
		};
	}
	if (!out.lint && /\[tool\.ruff/.test(pyproject)) out.lint = {
		command: "ruff check .",
		from: "Ruff in pyproject.toml"
	};
	if (files.has("go.mod")) {
		out.test ??= {
			command: "go test ./...",
			from: "go.mod"
		};
		out.testFile ??= {
			command: "go test \"./$(dirname {file})\"",
			from: "go.mod (Go tests run by package)"
		};
		out.ci ??= {
			command: "go build ./...",
			from: "go.mod"
		};
		out.lint ??= {
			command: "go vet ./...",
			from: "go.mod"
		};
	}
	if (files.has("Cargo.toml")) {
		out.test ??= {
			command: "cargo test",
			from: "Cargo.toml"
		};
		out.ci ??= {
			command: "cargo build",
			from: "Cargo.toml"
		};
	}
	const targets = files.has("Makefile") ? makeTargets(files) : /* @__PURE__ */ new Set();
	if (targets.has("test")) out.test ??= {
		command: "make test",
		from: "Makefile target test"
	};
	if (targets.has("lint")) out.lint ??= {
		command: "make lint",
		from: "Makefile target lint"
	};
	if (targets.has("build")) out.ci ??= {
		command: "make build",
		from: "Makefile target build"
	};
	return out;
}
var cache = /* @__PURE__ */ new Map();
/** What detection finds on the project's default branch, remembered per commit. Empty when it cannot be read. */
function detectedFor(repoPath, branch) {
	const ref = branch?.trim() || "HEAD";
	let commit;
	try {
		commit = execFileSync("git", [
			"rev-parse",
			"--verify",
			"--quiet",
			`${ref}^{commit}`
		], {
			cwd: repoPath,
			encoding: "utf8",
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			]
		}).trim();
	} catch {
		return {};
	}
	const key = `${path.resolve(repoPath)}\0${ref}`;
	const known = cache.get(key);
	if (known?.commit === commit) return known.detected;
	const detected = detectCommands(gitFiles(repoPath, commit));
	cache.set(key, {
		commit,
		detected
	});
	return detected;
}
var PIPELINE_FIELD = {
	setup: "setupCommand",
	test: "testCommand",
	testFile: "testFileCommand",
	lint: "lintCommand",
	ci: "ciCommand"
};
var REPO_FIELD = {
	setup: "setupCommand",
	test: "testCommand",
	testFile: "testFileCommand",
	lint: "lintCommand",
	ci: "ciCommand"
};
var COMMAND_FIELDS = [
	"setup",
	"test",
	"testFile",
	"lint",
	"ci"
];
/**
* The commands a project's work is checked with, and where each came from: its own setting, what Kolebra detected
* in its repository, or the Pipeline default. Setup is blank when only the lockfile can say (the merge gate and
* the survey work it out from the checkout they install in).
*/
function projectCommands(settings, repoPath) {
	const repo = settings.repos.find((r) => r.repoPath.trim() && path.resolve(r.repoPath) === path.resolve(repoPath));
	let detected = null;
	const detect = () => detected ??= repo ? detectedFor(repo.repoPath, repo.defaultBranch) : {};
	const out = {
		commands: {},
		from: {},
		detected: {}
	};
	for (const field of COMMAND_FIELDS) {
		const own = repo?.[REPO_FIELD[field]];
		if (typeof own === "string" && own.trim()) {
			out.commands[field] = own;
			out.from[field] = "project";
			continue;
		}
		const found = detect()[field];
		if (found) {
			out.commands[field] = found.command;
			out.from[field] = "detected";
			out.detected[field] = found.from;
			continue;
		}
		const fallback = String(settings.pipeline[PIPELINE_FIELD[field]] ?? "");
		const script = /^(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+([\w:.-]+)\s*$/.exec(fallback.trim())?.[1];
		const scripts = detect().scripts;
		if (script && scripts && !scripts.includes(script)) {
			out.commands[field] = "";
			out.from[field] = "none";
			out.detected[field] = `package.json has no "${script}" script`;
			continue;
		}
		const bin = /^(?:npx|pnpm exec|yarn|bunx)\s+([@\w][\w./-]*)/.exec(fallback.trim())?.[1];
		const packages = detect().packages;
		if (bin && packages && !packages.includes(bin) && !(scripts ?? []).includes(bin)) {
			out.commands[field] = "";
			out.from[field] = "none";
			out.detected[field] = `package.json does not depend on ${bin}`;
			continue;
		}
		out.commands[field] = fallback;
		out.from[field] = "default";
	}
	return out;
}
/**
* A project's command fields as the engineer typed them, checked before they are saved: a test command holding the
* one-file placeholder belongs in the one-file field (moved there when that is empty, with a note; otherwise the save
* stops), and a one-file command without the placeholder cannot run one file.
*/
function settleCommandFields(prior, next) {
	const notes = [];
	return {
		repos: next.map((repo) => {
			const name = repo.jiraProjectKey.trim() || path.basename(repo.repoPath.trim()) || "A project";
			const was = prior.find((p) => p.repoPath.trim() && repo.repoPath.trim() && path.resolve(p.repoPath) === path.resolve(repo.repoPath));
			const test = repo.testCommand?.trim() ?? "";
			const testFile = repo.testFileCommand?.trim() ?? "";
			let out = repo;
			if (test.includes("{file}")) {
				if (!testFile) {
					out = {
						...out,
						testCommand: null,
						testFileCommand: test
					};
					notes.push(`${name}: "${test}" runs one test file ({file} is its path), so it is saved as the one-file test command, and the test command is left to Kolebra's detection.`);
				} else if (was?.testCommand?.trim() !== test) throw new Error(`${name}: the test command "${test}" holds {file}, which only the one-file test command can use. Remove it from the test command. Nothing was saved.`);
			}
			if (testFile && !testFile.includes("{file}") && was?.testFileCommand?.trim() !== testFile) throw new Error(`${name}: the one-file test command "${testFile}" needs {file} where the test file's path goes, such as "npx jest --ci {file}". Nothing was saved.`);
			return out;
		}),
		notes
	};
}
// src/main/requirements/surveyChecks.ts
var TIMEOUT_MS = 9e5;
var SETUP_TIMEOUT_MS = 12e5;
var TAIL_CHARS = 4e3;
/** What the probe test fails with: seeing it in the one-file command's output proves the command ran the test. */
var PROBE_MARKER = "KOLEBRA_PROBE";
/** The last lines of `output`, short enough for the context. */
function outputTail(output) {
	const tail = output.replace(/\r/g, "").trimEnd().split("\n").slice(-40).join("\n");
	return tail.length > TAIL_CHARS ? tail.slice(-4e3) : tail;
}
/** Whether a failed command failed because it is not there at all (no such script, program or binary), not because what it checks failed. */
function commandMissing(exitCode, output) {
	if (exitCode === 127) return true;
	return /Missing script:|command not found|could not determine executable to run|is not recognized as an internal or external command|No such file or directory.*\b(npm|npx|node|python|pytest)\b|Unknown command:|error: no such command/i.test(output);
}
var TEST_FILE = /(^|\/)(__tests__\/.+\.[cm]?[jt]sx?|[^/]+\.(test|spec)\.[cm]?[jt]sx?|test_[^/]+\.py|[^/]+_test\.py|[^/]+_test\.go)$/;
/**
* A probe test for the one-file command: a test that only fails with PROBE_MARKER, written beside an existing test
* of the same kind (so the runner's configuration picks it up), or at the root when there is none. Null when the
* command's language is not one Kolebra can write a probe for.
*/
function probeFor(dir, testFileCommand) {
	const tests = folderFiles(dir).list().filter((f) => TEST_FILE.test(f));
	const python = /\bpytest\b|\bpython\b/.test(testFileCommand);
	const go = /\bgo test\b/.test(testFileCommand);
	if (python) {
		const near = tests.find((f) => f.endsWith(".py"));
		const at = near ? path.posix.dirname(near) : ".";
		return {
			file: path.posix.join(at, "test_kolebra_probe.py"),
			text: `def test_kolebra_probe():\n    raise AssertionError("${PROBE_MARKER}")\n`
		};
	}
	if (go) {
		const near = tests.find((f) => f.endsWith("_test.go"));
		if (!near) return null;
		const pkg = /^package\s+(\w+)/m.exec(fs.readFileSync(path.join(dir, near), "utf8"))?.[1];
		if (!pkg) return null;
		return {
			file: path.posix.join(path.posix.dirname(near), "kolebra_probe_test.go"),
			text: `package ${pkg}\n\nimport "testing"\n\nfunc TestKolebraProbe(t *testing.T) {\n\tt.Fatal("${PROBE_MARKER}")\n}\n`
		};
	}
	const near = tests.find((f) => /\.[cm]?[jt]sx?$/.test(f));
	const ext = near ? /\.([cm]?[jt]sx?)$/.exec(near)?.[1] ?? "js" : "js";
	const at = near ? path.posix.dirname(near) : ".";
	const name = near && /(^|\/)__tests__\//.test(near) ? `kolebra-probe.${ext}` : `kolebra-probe.test.${ext}`;
	return {
		file: path.posix.join(at, name),
		text: `it("kolebra probe", () => {\n  throw new Error("${PROBE_MARKER}");\n});\n`
	};
}
async function runSurveyChecks(opts) {
	const branch = opts.defaultBranch?.trim() || "HEAD";
	const rev = await git(opts.repoPath, [
		"rev-parse",
		"--verify",
		"-q",
		`${branch}^{commit}`
	], { allowFailure: true });
	const commit = rev.code === 0 ? rev.stdout.trim() : null;
	if (!commit) return {
		commit: null,
		branch,
		checks: [],
		error: `the branch ${branch} was not found`
	};
	let scratch;
	try {
		scratch = await opts.worktrees.createScratch(opts.repoPath, `survey-checks-${Date.now()}`, commit);
	} catch (err) {
		return {
			commit,
			branch,
			checks: [],
			error: `a copy of ${branch} could not be made: ${err.message}`
		};
	}
	fs.mkdirSync(opts.logDir, { recursive: true });
	const checks = [];
	try {
		const steps = [
			{
				name: "setup",
				command: setupCommandFor(scratch, opts.commands.setup)
			},
			{
				name: "build",
				command: opts.commands.build.trim() || null
			},
			{
				name: "test",
				command: opts.commands.test.trim() || null
			},
			{
				name: "testFile",
				command: opts.commands.testFile?.trim() || null
			},
			{
				name: "lint",
				command: opts.commands.lint.trim() || null
			}
		].filter((s) => s.name === "setup" || !opts.only || opts.only.includes(s.name));
		let setupFailed = false;
		for (const step of steps) {
			if (opts.signal.aborted) throw new Error("stopped");
			const skipped = (note) => ({
				name: step.name,
				command: step.command,
				outcome: "skipped",
				exitCode: null,
				durationMs: 0,
				logFile: null,
				tail: "",
				note
			});
			if (!step.command) {
				checks.push(skipped(step.name === "setup" ? "no install command is set and none follows from a lockfile" : "no command is set or detected for the project"));
				continue;
			}
			if (setupFailed) {
				checks.push(skipped("not run: installing the dependencies failed"));
				continue;
			}
			let command = step.command;
			let probe = null;
			if (step.name === "testFile") {
				if (!command.includes("{file}")) {
					checks.push(skipped("the one-file test command has no {file} placeholder, so it cannot run one file"));
					continue;
				}
				probe = probeFor(scratch, command);
				if (!probe) {
					checks.push(skipped("Kolebra cannot write a probe test for this kind of project, so the command was not checked"));
					continue;
				}
				fs.mkdirSync(path.dirname(path.join(scratch, probe.file)), { recursive: true });
				fs.writeFileSync(path.join(scratch, probe.file), probe.text);
				command = command.split("{file}").join(`'${probe.file.replace(/'/g, `'\\''`)}'`);
			}
			opts.progress(`check: ${step.name}: ${command}`);
			const started = Date.now();
			const timeoutMs = opts.timeoutMs ?? (step.name === "setup" ? SETUP_TIMEOUT_MS : TIMEOUT_MS);
			const r = await runShell(command, {
				cwd: scratch,
				timeoutMs,
				signal: opts.signal
			});
			if (opts.signal.aborted) throw new Error("stopped");
			if (probe) fs.rmSync(path.join(scratch, probe.file), { force: true });
			const durationMs = Date.now() - started;
			const output = `${r.stdout}${r.stdout && r.stderr ? "\n" : ""}${r.stderr}`;
			const logFile = path.join(opts.logDir, `${step.name}.log`);
			fs.writeFileSync(logFile, `$ ${command}\n(exit ${r.code ?? "none"}, ${Math.round(durationMs / 1e3)}s, on ${branch} at ${commit.slice(0, 10)})\n\n${output}`);
			const outcome = r.code === null && durationMs >= timeoutMs ? "timed_out" : probe ? r.code !== 0 && output.includes("KOLEBRA_PROBE") ? "passed" : "does_not_run" : r.code === 0 ? "passed" : commandMissing(r.code, output) ? "does_not_run" : "failed";
			const note = probe ? outcome === "passed" ? `it ran a probe test (${probe.file}) and showed its failure` : `it did not run a probe test (${probe.file}): ${r.code === 0 ? "it passed, so the test never ran" : `its failure "${PROBE_MARKER}" is not in the output`}` : null;
			checks.push({
				name: step.name,
				command: step.command,
				outcome,
				exitCode: r.code,
				durationMs,
				logFile,
				tail: outputTail(output),
				note
			});
			opts.progress(`check: ${step.name}: ${outcome.replace(/_/g, " ")}${r.code !== null && r.code !== 0 && !probe ? ` (exit ${r.code})` : ""}`);
			if (step.name === "setup" && outcome !== "passed") setupFailed = true;
		}
	} finally {
		await opts.worktrees.remove(opts.repoPath, scratch).catch(() => void 0);
	}
	return {
		commit,
		branch,
		checks,
		error: null
	};
}
var LABELS = {
	setup: "install dependencies",
	build: "build (continuous integration)",
	test: "test",
	testFile: "one-file test",
	lint: "lint"
};
/** How a check went, as a suggestion's check reads it. */
function commandCheck(c) {
	if (!c || c.outcome === "skipped") return "not_checked";
	if (c.outcome === "passed") return "works";
	if (c.outcome === "failed" || c.outcome === "timed_out") return "fails";
	return "does_not_run";
}
/** The checks' results as the survey's context gives them. */
function surveyChecksContext(result, from) {
	if (result.error) return `Kolebra could not run the project's checks before this survey: ${result.error}.`;
	const lines = [`Kolebra ran the project's checks on a fresh copy of ${result.branch} (commit ${result.commit?.slice(0, 10)}) before this survey:`];
	for (const c of result.checks) {
		const what = `${LABELS[c.name]}${c.command ? ` "${c.command}"` : ""}${from?.[c.name] ? ` (${from[c.name]})` : ""}`;
		if (c.outcome === "skipped") {
			lines.push(`- ${what}: skipped (${c.note})`);
			continue;
		}
		const result_ = c.outcome === "passed" ? c.name === "testFile" ? `works: ${c.note}` : "passed" : c.outcome === "timed_out" ? "timed out" : c.outcome === "does_not_run" ? c.name === "testFile" ? `does not work: ${c.note}` : `the command does not exist here (exit ${c.exitCode})` : `failed, exit ${c.exitCode}`;
		lines.push(`- ${what}: ${result_}, ${Math.round(c.durationMs / 1e3)}s. Whole output: ${c.logFile}`);
		if (c.outcome !== "passed" && c.tail) lines.push("  Last lines:", ...c.tail.split("\n").map((l) => `  | ${l}`));
	}
	return lines.join("\n");
}
// src/main/requirements/bundle.ts
var ROOT = "bundle";
function runTar(args) {
	return new Promise((resolve, reject) => {
		execFile("tar", args, { maxBuffer: 16777216 }, (err, _out, stderr) => err ? reject(new Error(String(stderr).trim().split("\n").slice(-3).join(" ") || err.message)) : resolve());
	});
}
/** A file name for a project's bundle: "SHOP-requirements-2026-12-06.kolebra-requirements". */
function bundleFileName(project, at = /* @__PURE__ */ new Date()) {
	return `${(project.jiraProjectKey.trim() || path.basename(project.repoPath)).replace(/[^\w.-]+/g, "-") || "project"}-requirements-${at.toISOString().slice(0, 10)}.${REQUIREMENTS_BUNDLE_EXTENSION}`;
}
/** Every regular file under `dir`, relative to it, with "/" between the parts. Links are left out. */
function filesUnder(dir) {
	const out = [];
	const walk = (at, rel) => {
		for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
			const next = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(path.join(at, entry.name), next);
			else if (entry.isFile()) out.push(next);
		}
	};
	if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) walk(dir, "");
	return out.sort();
}
function sameContent(a, b) {
	const sa = fs.statSync(a);
	const sb = fs.statSync(b);
	if (sa.size !== sb.size) return false;
	const hash = (f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");
	return hash(a) === hash(b);
}
/** Writes the project's requirements, conversations and attachments into one bundle file at `target`. */
async function exportBundle(deps, project, target) {
	const repoPath = project.repoPath;
	const folder = deps.folder(repoPath);
	const { requirements } = readRequirements(folder);
	const space = deps.space(repoPath);
	const staging = fs.mkdtempSync(path.join(os.tmpdir(), "kolebra-bundle-"));
	try {
		const root = path.join(staging, ROOT);
		fs.mkdirSync(path.join(root, "requirements"), { recursive: true });
		for (const r of requirements) fs.copyFileSync(path.join(folder, r.file), path.join(root, "requirements", r.file));
		const conversations = deps.db.listRequirementsConversations(repoPath).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((conversation) => ({
			conversation: {
				...conversation,
				repoPath: "",
				sessionId: null,
				sessionCostUsd: 0,
				busy: false
			},
			messages: deps.db.listRequirementsMessages(conversation.id).filter((m) => !m.pending),
			questions: deps.db.listRequirementsQuestions(conversation.id)
		}));
		fs.writeFileSync(path.join(root, "conversations.json"), JSON.stringify(conversations, null, 2));
		const attachmentsDir = deps.attachmentsDir(space);
		const attachments = filesUnder(attachmentsDir);
		for (const rel of attachments) {
			const to = path.join(root, "attachments", ...rel.split("/"));
			fs.mkdirSync(path.dirname(to), { recursive: true });
			fs.copyFileSync(path.join(attachmentsDir, ...rel.split("/")), to);
		}
		const head = await git(repoPath, [
			"rev-parse",
			"--verify",
			"-q",
			`${project.defaultBranch || "HEAD"}^{commit}`
		], { allowFailure: true }).catch(() => null);
		const manifest = {
			format: 1,
			writtenBy: deps.writtenBy,
			exportedAt: (/* @__PURE__ */ new Date()).toISOString(),
			project: {
				key: project.jiraProjectKey.trim(),
				name: path.basename(repoPath.replace(/[\\/]+$/, "")),
				gitRemote: project.gitRemote ?? null,
				defaultBranch: project.defaultBranch,
				commit: head && head.code === 0 ? head.stdout.trim() : null,
				space
			},
			requirements: requirements.map((r) => ({
				id: r.id,
				title: r.title,
				status: r.status,
				file: r.file,
				hash: r.hash
			})),
			conversations: conversations.map((c) => ({
				id: c.conversation.id,
				title: c.conversation.title,
				messages: c.messages.length,
				questions: c.questions.length,
				costUsd: c.conversation.costUsd
			})),
			attachments: attachments.length
		};
		fs.writeFileSync(path.join(root, "manifest.json"), JSON.stringify(manifest, null, 2));
		fs.mkdirSync(path.dirname(target), { recursive: true });
		await (deps.tar ?? runTar)([
			"-czf",
			target,
			"-C",
			staging,
			ROOT
		]);
		return {
			file: target,
			bytes: fs.statSync(target).size,
			manifest
		};
	} finally {
		fs.rmSync(staging, {
			recursive: true,
			force: true
		});
	}
}
/** Unpacks and checks a bundle. The caller closes it. */
async function openBundle(deps, file, targetSpace) {
	if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`There is no file at ${file}.`);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kolebra-bundle-"));
	const close = () => fs.rmSync(dir, {
		recursive: true,
		force: true
	});
	try {
		try {
			await (deps.tar ?? runTar)([
				"-xzf",
				file,
				"-C",
				dir
			]);
		} catch (err) {
			throw new Error(`${path.basename(file)} is not a requirements bundle, or is damaged (${err.message}).`);
		}
		const root = path.join(dir, ROOT);
		assertNoLinks(dir);
		let manifest;
		try {
			manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
		} catch {
			throw new Error(`${path.basename(file)} is not a requirements bundle: it has no manifest.`);
		}
		if (typeof manifest.format !== "number" || !manifest.project) throw new Error(`${path.basename(file)} is not a requirements bundle: its manifest can't be read.`);
		if (manifest.format > 1) throw new Error(`${path.basename(file)} was written by a newer version (${manifest.writtenBy?.app ?? "an app"} ${manifest.writtenBy?.version ?? ""}). Update this app to import it.`);
		const from = typeof manifest.project.space === "string" ? manifest.project.space : "";
		const respace = (text) => from && from !== targetSpace ? text.split(`${ATTACHMENT_SCHEME}${from}/`).join(`${ATTACHMENT_SCHEME}${targetSpace}/`) : text;
		const rekey = (key) => from && from !== targetSpace && key.startsWith(`${from}/`) ? `${targetSpace}/${key.slice(from.length + 1)}` : key;
		const problems = [];
		const requirementsDir = path.join(root, "requirements");
		const requirements = [];
		if (fs.existsSync(requirementsDir)) {
			const turned = path.join(dir, "turned");
			fs.mkdirSync(turned);
			for (const name of fs.readdirSync(requirementsDir)) {
				if (name === "README.md" || !/\.(md|markdown)$/i.test(name) || name !== path.basename(name)) continue;
				fs.writeFileSync(path.join(turned, name), respace(fs.readFileSync(path.join(requirementsDir, name), "utf8")));
			}
			const read = readRequirements(turned);
			problems.push(...read.problems);
			for (const doc of read.requirements) requirements.push({
				file: doc.file,
				text: fs.readFileSync(path.join(turned, doc.file), "utf8"),
				doc
			});
		}
		let conversations = [];
		const conversationsFile = path.join(root, "conversations.json");
		if (fs.existsSync(conversationsFile)) {
			const raw = JSON.parse(fs.readFileSync(conversationsFile, "utf8"));
			if (!Array.isArray(raw)) throw new Error(`${path.basename(file)}: its conversations can't be read.`);
			const attachment = (a) => ({
				...a,
				key: a.key ? rekey(a.key) : a.key,
				location: a.location ? respace(a.location) : a.location,
				frames: (a.frames ?? []).map(rekey)
			});
			conversations = raw.filter((c) => c && c.conversation && typeof c.conversation.id === "string").map((c) => ({
				conversation: c.conversation,
				messages: (Array.isArray(c.messages) ? c.messages : []).map((m) => ({
					...m,
					text: respace(m.text ?? ""),
					attachments: (m.attachments ?? []).map(attachment)
				})),
				questions: Array.isArray(c.questions) ? c.questions : []
			}));
		}
		return {
			dir,
			manifest,
			requirements,
			conversations,
			attachments: filesUnder(path.join(root, "attachments")),
			problems,
			close
		};
	} catch (err) {
		close();
		throw err;
	}
}
function assertNoLinks(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isSymbolicLink()) throw new Error("The bundle holds a link, which a requirements bundle never does. It was not imported.");
		if (entry.isDirectory()) assertNoLinks(full);
	}
}
/** A stable id of its own for a record whose id another project here already uses. */
function scopedId(scope, id) {
	const h = createHash("sha256").update(`${scope}\0${id}`).digest("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}
function plan(deps, project, file, opened) {
	const repoPath = path.resolve(project.repoPath);
	const here = readRequirements(deps.folder(repoPath)).requirements;
	const byId = new Map(here.map((r) => [r.id, r]));
	const added = [];
	const changed = [];
	const unchanged = [];
	for (const r of opened.requirements) {
		const mine = byId.get(r.doc.id);
		if (!mine) added.push(r);
		else if (mine.hash === r.doc.hash) unchanged.push(r.doc.id);
		else changed.push({
			...r,
			existingFile: mine.file
		});
	}
	const attachmentsDir = deps.attachmentsDir(deps.space(repoPath));
	const copy = [];
	const different = [];
	let present = 0;
	for (const rel of opened.attachments) {
		const from = path.join(opened.dir, ROOT, "attachments", ...rel.split("/"));
		const to = path.join(attachmentsDir, ...rel.split("/"));
		if (!fs.existsSync(to)) copy.push({
			from,
			to
		});
		else if (sameContent(from, to)) present += 1;
		else different.push(rel);
	}
	const conversations = [];
	let addedConversations = 0;
	let updated = 0;
	for (const c of opened.conversations) {
		let id = c.conversation.id;
		let existing = deps.db.getRequirementsConversation(id);
		const remap = Boolean(existing) && path.resolve(existing.repoPath) !== repoPath;
		const mapId = (x) => remap ? scopedId(project.id ?? repoPath, x) : x;
		if (remap) {
			id = mapId(id);
			existing = deps.db.getRequirementsConversation(id);
		}
		const messages = c.messages.map((m) => ({
			...m,
			id: mapId(m.id),
			conversationId: id,
			pending: false
		}));
		const questions = c.questions.map((q) => ({
			...q,
			conversationId: id,
			messageId: q.messageId ? mapId(q.messageId) : q.messageId
		}));
		conversations.push({
			conversation: {
				...c.conversation,
				id,
				repoPath
			},
			messages,
			questions,
			isNew: !existing
		});
		if (existing) updated += 1;
		else addedConversations += 1;
	}
	const notes = [...opened.problems];
	const m = opened.manifest.project;
	const sameRemote = m.gitRemote && project.gitRemote && m.gitRemote === project.gitRemote;
	const sameKey = m.key && project.jiraProjectKey.trim() && m.key.toUpperCase() === project.jiraProjectKey.trim().toUpperCase();
	if (m.gitRemote && project.gitRemote && !sameRemote) notes.push(`The bundle was exported from another repository (${m.gitRemote}); this project's is ${project.gitRemote}.`);
	else if (!sameRemote && !sameKey) notes.push(`The bundle was exported from the project ${m.key || m.name}; this one is ${project.jiraProjectKey.trim() || path.basename(repoPath)}. Check it is the same application.`);
	if (different.length) notes.push(`${different.length} attachment${different.length === 1 ? "" : "s"} here ${different.length === 1 ? "has" : "have"} the same name as one in the bundle but other content: the one${different.length === 1 ? "" : "s"} here ${different.length === 1 ? "is" : "are"} kept.`);
	return {
		preview: {
			file,
			manifest: opened.manifest,
			requirements: {
				added: added.map((r) => r.doc.id),
				changed: changed.map((r) => r.doc.id),
				unchanged
			},
			conversations: {
				added: addedConversations,
				updated
			},
			attachments: {
				added: copy.length,
				present,
				different
			},
			notes
		},
		added,
		changed,
		copy,
		conversations
	};
}
/** What importing the bundle into the project would do. Nothing is written. */
async function previewBundle(deps, project, file) {
	const opened = await openBundle(deps, file, deps.space(project.repoPath));
	try {
		return plan(deps, project, file, opened).preview;
	} finally {
		opened.close();
	}
}
/** Imports the bundle into the project: see the notes at the top for what is added, replaced and left alone. */
async function importBundle(deps, project, file, opts) {
	const repoPath = path.resolve(project.repoPath);
	const opened = await openBundle(deps, file, deps.space(repoPath));
	try {
		const p = plan(deps, project, file, opened);
		const folder = deps.folder(repoPath);
		for (const c of p.copy) {
			fs.mkdirSync(path.dirname(c.to), { recursive: true });
			fs.copyFileSync(c.from, c.to);
		}
		for (const r of p.added) fs.writeFileSync(freeFile(folder, r.file), r.text);
		const replaced = [];
		const kept = [];
		for (const r of p.changed) {
			if (!opts.replaceChanged) {
				kept.push(r.doc.id);
				continue;
			}
			fs.rmSync(path.join(folder, r.existingFile), { force: true });
			fs.writeFileSync(path.join(folder, r.file), r.text);
			replaced.push(r.doc.id);
		}
		writeIndex(folder, readRequirements(folder).requirements);
		for (const c of p.conversations) {
			const existing = deps.db.getRequirementsConversation(c.conversation.id);
			const known = new Map((existing ? deps.db.listRequirementsMessages(c.conversation.id) : []).map((m) => [m.id, m]));
			const caughtUp = c.messages.some((m) => known.get(m.id)?.text !== m.text);
			const costBefore = existing?.costUsd ?? 0;
			const conversation = existing ? {
				...existing,
				costUsd: Math.max(existing.costUsd, c.conversation.costUsd),
				updatedAt: [existing.updatedAt, c.conversation.updatedAt].sort().at(-1),
				...caughtUp ? {
					sessionId: null,
					sessionCostUsd: 0
				} : {}
			} : {
				...c.conversation,
				sessionId: null,
				sessionCostUsd: 0,
				busy: false
			};
			deps.db.upsertRequirementsConversation(conversation);
			if (!existing || caughtUp) deps.db.setRequirementsSessionState(conversation.id, {
				contextTokens: 0,
				seen: null
			});
			for (const m of c.messages) deps.db.upsertRequirementsMessage(m);
			for (const q of c.questions) deps.db.upsertRequirementsQuestion(q);
			recordSpend(deps.db, deps.bus ?? null, {
				repoPath,
				category: "elicitation",
				label: `${conversation.title} (imported)`,
				refId: conversation.id,
				costUsd: c.conversation.costUsd - costBefore
			});
			deps.bus?.emit({
				kind: "requirements.conversation",
				conversation: {
					...conversation,
					busy: false
				}
			});
			deps.bus?.emit({
				kind: "requirements.questions",
				conversationId: conversation.id,
				questions: deps.db.listRequirementsQuestions(conversation.id)
			});
		}
		deps.bus?.emit({
			kind: "requirements.changed",
			repoPath
		});
		return {
			requirements: {
				added: p.preview.requirements.added,
				replaced,
				kept,
				unchanged: p.preview.requirements.unchanged
			},
			conversations: p.preview.conversations,
			attachments: p.preview.attachments,
			notes: p.preview.notes
		};
	} finally {
		opened.close();
	}
}
/** Where to write a requirement file that is new here: its own name, or one beside it when that name is taken. */
function freeFile(folder, name) {
	fs.mkdirSync(folder, { recursive: true });
	const ext = path.extname(name);
	const stem = name.slice(0, name.length - ext.length);
	let candidate = name;
	for (let n = 2; fs.existsSync(path.join(folder, candidate)); n++) candidate = `${stem}-${n}${ext}`;
	return path.join(folder, candidate);
}
/** The title a conversation has until its first message names it. */
var UNTITLED = "New conversation";
/**
* The elicitation half of the Requirements page's back end: conversations with the Requirements Elicitator Agent (one
* per repository, several allowed), repository surveys with their checks, and the project's requirement files. It
* knows nothing of tickets, workflows or runs, so the standalone Elicitator is built on it alone; Kolebra adds the
* tickets in RequirementsService (./service).
*/
var ElicitationService = class {
	deps;
	/** Turns under way, by conversation id. */
	turns = /* @__PURE__ */ new Map();
	/** The agent's reply being written, by conversation id, so a page that opens mid-turn sees it. */
	live = /* @__PURE__ */ new Map();
	/** Repositories being surveyed now: one survey at a time each, since a survey writes many files. */
	surveys = /* @__PURE__ */ new Set();
	/** Where attachments sent to the agent are kept. */
	attachmentStore;
	/** Where attachments' virtual addresses lead on this computer. */
	resolver;
	/** Each conversation's questions, numbered once in the order the agent asked them. */
	questions;
	constructor(deps) {
		this.deps = deps;
		this.attachmentStore = deps.resolver?.store ?? deps.attachmentStore ?? new LocalAttachmentStore(() => deps.store.attachmentsDirectory);
		this.questions = new QuestionBook(deps.db, deps.bus);
		this.resolver = deps.resolver ?? new AttachmentResolver(this.attachmentStore, () => deps.store.attachmentCacheDir, (repoPath) => projectAt$1(deps.store.get(), repoPath)?.attachmentMappings);
	}
	listConversations(repoPath) {
		return this.deps.db.listRequirementsConversations(repoPath).map((c) => this.withBusy(c));
	}
	/** A new conversation about the repository; `startedBy` names the outside agent that started it, if one did. */
	createConversation(repoPath, startedBy = null, title) {
		this.assertRepo(repoPath);
		const now = (/* @__PURE__ */ new Date()).toISOString();
		const c = {
			id: randomUUID(),
			repoPath: path.resolve(repoPath),
			title: title?.trim() || UNTITLED,
			sessionId: null,
			busy: false,
			costUsd: 0,
			sessionCostUsd: 0,
			startedBy,
			createdAt: now,
			updatedAt: now
		};
		this.deps.db.upsertRequirementsConversation(c);
		this.deps.bus.emit({
			kind: "requirements.conversation",
			conversation: c
		});
		return c;
	}
	renameConversation(id, title) {
		const c = this.conversation(id);
		c.title = title.trim() || UNTITLED;
		c.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
		this.deps.db.upsertRequirementsConversation(c);
		const out = this.withBusy(c);
		this.deps.bus.emit({
			kind: "requirements.conversation",
			conversation: out
		});
		return out;
	}
	deleteConversation(id) {
		if (this.turns.has(id)) throw new Error("The agent is answering in this conversation. Stop it first.");
		this.deps.db.deleteRequirementsConversation(id);
		fs.rmSync(this.sessionDir(id), {
			recursive: true,
			force: true
		});
		this.deps.bus.emit({
			kind: "requirements.conversationDeleted",
			conversationId: id
		});
	}
	/** One conversation, or null when it no longer exists. */
	getConversation(id) {
		const c = this.deps.db.getRequirementsConversation(id);
		return c ? this.withBusy(c) : null;
	}
	/** The conversation's questions, in the order asked, open and settled. */
	listQuestions(conversationId) {
		this.conversation(conversationId);
		return this.questions.list(conversationId);
	}
	listMessages(conversationId) {
		const saved = this.deps.db.listRequirementsMessages(conversationId);
		const live = this.live.get(conversationId);
		return live ? [...saved, live] : saved;
	}
	/**
	* The engineer's message in, the agent's reply out (returned once complete; it grows through events meanwhile).
	* `author` names the outside agent that wrote the message; null is a person on the Requirements page. Attached
	* files are saved in the attachment store first (frames are taken from videos), and the agent is told to look at
	* each one. With `handoff`, the message is a transcript handed off from elsewhere (see handoffMessage): the agent
	* writes the requirements it settles before asking anything, then lists its open questions or carries the
	* elicitation on from that baseline. With `questions`, the message is the engineer's replies to some of the
	* conversation's questions (and `text` is unused): each answer is recorded at once, in the engineer's words; a
	* question asked about stays open for the agent to explain.
	*/
	async send(conversationId, text, author = null, attachmentInputs = [], opts = {}) {
		const conversation = this.conversation(conversationId);
		const replies = opts.questions ?? null;
		if (replies) text = questionRepliesMessage(this.questions.list(conversationId), replies);
		if (!text.trim() && !attachmentInputs.length) throw new Error("Write a message first.");
		if (this.turns.has(conversationId)) throw new Error("The agent is still answering. Wait for it, or stop it.");
		if (!this.deps.keys.candidates().length) throw new Error("Add a working Anthropic API key in Settings to talk with the agent.");
		this.assertRepo(conversation.repoPath);
		const abort = new AbortController();
		this.turns.set(conversationId, abort);
		let attachments;
		try {
			attachments = await saveAttachments(this.attachmentStore, this.projectSpace(conversation.repoPath), attachmentInputs, this.deps.attachments);
		} catch (err) {
			this.turns.delete(conversationId);
			throw err;
		}
		const now = (/* @__PURE__ */ new Date()).toISOString();
		const userMessage = {
			id: randomUUID(),
			conversationId,
			role: "user",
			author,
			text: text.trim(),
			activity: [],
			files: [],
			attachments,
			pending: false,
			error: null,
			costUsd: 0,
			ts: now
		};
		this.deps.db.upsertRequirementsMessage(userMessage);
		this.deps.bus.emit({
			kind: "requirements.message",
			message: userMessage
		});
		for (const reply of replies ?? []) if (reply.kind === "answer") this.questions.answer(conversationId, reply.number, reply.text.trim(), "engineer");
		if (conversation.title === UNTITLED) {
			conversation.title = titleFrom(text.trim() || attachments.map((a) => a.name).join(", "));
			this.deps.db.upsertRequirementsConversation(conversation);
		}
		const reply = {
			id: randomUUID(),
			conversationId,
			role: "agent",
			author: null,
			text: "",
			activity: [],
			files: [],
			attachments: [],
			pending: true,
			error: null,
			costUsd: 0,
			ts: new Date(Date.now() + 1).toISOString()
		};
		this.live.set(conversationId, reply);
		this.emitConversation(conversation);
		this.deps.bus.emit({
			kind: "requirements.message",
			message: reply
		});
		let lastEmit = 0;
		let pendingEmit = null;
		const emitReply = (force = false) => {
			const now = Date.now();
			if (!force && now - lastEmit < 100) {
				if (!pendingEmit) pendingEmit = setTimeout(() => emitReply(true), 100 - (now - lastEmit));
				return;
			}
			if (pendingEmit) clearTimeout(pendingEmit);
			pendingEmit = null;
			lastEmit = now;
			this.deps.bus.emit({
				kind: "requirements.message",
				message: { ...reply }
			});
		};
		const pipeline = this.deps.store.get().pipeline;
		const requirementsDir = this.folder(conversation.repoPath);
		const docs = readRequirements(requirementsDir);
		const earlier = this.deps.db.listRequirementsMessages(conversationId).filter((m) => m.id !== userMessage.id);
		const recap = await Promise.all(earlier.filter((m) => m.text.trim() || m.role === "user").map(async (m) => ({
			role: m.role,
			text: m.role === "user" ? await withAttachments(m.text, m.attachments ?? [], this.attachmentStore) : m.text
		})));
		const agentText = await withAttachments(text.trim(), attachments, this.attachmentStore);
		const cited = await this.resolver.table(conversation.repoPath, docs.requirements.map((r) => r.body), { max: 40 });
		const links = [...earlier, userMessage].flatMap((m) => (m.attachments ?? []).filter((a) => a.kind === "link" && a.url).map((a) => a.url));
		const defaultBranch = this.repoMapping(conversation.repoPath)?.defaultBranch ?? null;
		const hasCode = await defaultBranchHasCode(conversation.repoPath, defaultBranch).catch(() => null);
		const requirementsModel = pipeline.requirementsModel?.trim() || pipeline.model;
		this.repoMapping(conversation.repoPath);
		const effective = projectCommands(this.deps.store.get(), conversation.repoPath);
		const survey = opts.survey ? {
			areaModel: pipeline.surveyAreaModel?.trim() || requirementsModel,
			commands: {
				test: effective.commands.test,
				testFile: effective.commands.testFile,
				lint: effective.commands.lint,
				ci: effective.commands.ci,
				setup: effective.commands.setup
			},
			checks: null,
			commandsFile: null
		} : null;
		let checked = null;
		let logDir = null;
		const readableDirs = this.resolver.readableDirs(conversation.repoPath, this.projectSpace(conversation.repoPath));
		const state = this.deps.db.getRequirementsSessionState(conversationId);
		const unknown = Boolean(conversation.sessionId) && state.seen?.sessionId !== conversation.sessionId;
		const rollOver = Boolean(conversation.sessionId) && (unknown || state.contextTokens > 15e4);
		if (rollOver) {
			const why = unknown ? "Kolebra had no record of what the last one held" : `the last one had grown to ${Math.round(state.contextTokens / 1e3)}k tokens`;
			reply.activity = [...reply.activity, `started a new session: ${why}`];
			emitReply();
		}
		const sessionId = rollOver ? null : conversation.sessionId;
		const seenFiles = sessionId && state.seen?.sessionId === sessionId ? state.seen.files : null;
		try {
			if (abort.signal.aborted) throw new Error("stopped");
			if (survey) {
				logDir = path.join(path.dirname(requirementsDir), "survey-checks", conversationId);
				fs.mkdirSync(logDir, { recursive: true });
				survey.commandsFile = path.join(logDir, COMMANDS_FILE);
				readableDirs.push(logDir);
			}
			if (survey && logDir && this.deps.worktrees) {
				const checks = await (this.deps.surveyChecks ?? runSurveyChecks)({
					repoPath: conversation.repoPath,
					defaultBranch,
					worktrees: this.deps.worktrees,
					commands: {
						setup: effective.commands.setup,
						build: survey.commands.ci,
						test: survey.commands.test,
						testFile: survey.commands.testFile,
						lint: survey.commands.lint
					},
					logDir,
					signal: abort.signal,
					progress: (line) => {
						reply.activity = [...reply.activity, line];
						emitReply();
					}
				});
				checked = checks;
				survey.checks = surveyChecksContext(checks, sourcesOfCommands(effective));
			}
			const result = await withTranscript(this.deps.transcripts, { repoPath: conversation.repoPath }, {
				agent: survey ? "repository_survey" : "requirements",
				model: requirementsModel,
				effort: pipeline.effort
			}, { conversationId }, (onMessage) => (this.deps.elicitator ?? runElicitatorTurn)({
				onMessage,
				repoPath: conversation.repoPath,
				model: requirementsModel,
				effort: pipeline.effort,
				maxTurns: survey ? Math.max(pipeline.maxTurnsPerNode, 300) : Math.max(pipeline.maxTurnsPerNode, 40),
				maxBudgetUsd: survey ? surveyBudget(pipeline) : pipeline.maxBudgetUsdPerNode,
				survey,
				sessionDir: this.sessionDir(conversationId),
				sessionId,
				sessionCostUsd: conversation.sessionCostUsd,
				seenFiles,
				text: agentText,
				handoff: opts.handoff ?? null,
				questions: {
					list: this.questions.list(conversationId),
					server: () => questionsServer(this.questions, conversationId, reply.id),
					backfill: !this.questions.list(conversationId).length && earlier.some((m) => m.role === "agent" && m.text.trim())
				},
				requirementFiles: () => requirementFilesServer({
					dir: requirementsDir,
					ticketed: () => new Set(this.deps.db.listRequirementTickets(conversation.repoPath).map((t) => t.requirementId)),
					questions: {
						book: this.questions,
						conversationId
					},
					onDropped: (file) => {
						reply.activity = [...reply.activity, `dropped requirements/${file}`];
						emitReply();
					}
				}),
				links,
				readableDirs,
				citedAttachments: cited,
				recap,
				requirements: docs.requirements,
				nextId: nextRequirementId(docs.requirements),
				requirementsDir,
				hasCode,
				defaultBranch,
				keys: this.deps.keys,
				signal: abort.signal,
				onText: (t) => {
					reply.text = t;
					emitReply();
				},
				onActivity: (line) => {
					reply.activity = [...reply.activity, line];
					emitReply();
				},
				onFile: (file) => {
					if (!reply.files.includes(file)) reply.files = [...reply.files, file];
					emitReply();
				},
				onLog: (line) => {
					reply.activity = [...reply.activity, line];
					emitReply();
				}
			}));
			reply.text = result.text;
			reply.costUsd = result.costUsd;
			reply.error = result.error;
			if (!reply.text && !reply.error) reply.error = "the agent did not answer";
			if (survey?.commandsFile && logDir && !abort.signal.aborted) {
				const note = await this.suggestCommands(conversation.repoPath, conversationId, defaultBranch, survey.commandsFile, logDir, effective, checked, abort.signal, (line) => {
					reply.activity = [...reply.activity, line];
					emitReply();
				}).catch((err) => `Kolebra could not check the commands the survey suggests: ${err.message}`);
				if (note) reply.text = `${reply.text}\n\n${note}`;
			}
			const fresh = this.deps.db.getRequirementsConversation(conversationId);
			recordSpend(this.deps.db, this.deps.bus, {
				repoPath: conversation.repoPath,
				category: "elicitation",
				label: fresh?.title ?? conversation.title,
				refId: conversationId,
				costUsd: result.costUsd
			});
			if (fresh) {
				fresh.sessionId = result.sessionId ?? (rollOver ? null : fresh.sessionId);
				fresh.sessionCostUsd = result.sessionCostUsd ?? fresh.sessionCostUsd;
				fresh.costUsd += result.costUsd;
				fresh.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
				this.deps.db.upsertRequirementsConversation(fresh);
				const after = readRequirements(requirementsDir).requirements;
				this.deps.db.setRequirementsSessionState(conversationId, {
					contextTokens: result.contextTokens ?? (rollOver ? 0 : state.contextTokens),
					seen: result.sessionId && !result.error ? {
						sessionId: result.sessionId,
						files: Object.fromEntries(after.map((r) => [r.file, r.hash]))
					} : state.seen
				});
			}
		} catch (err) {
			reply.error = err.message;
		} finally {
			if (pendingEmit) clearTimeout(pendingEmit);
			reply.pending = false;
			this.turns.delete(conversationId);
			this.live.delete(conversationId);
			if (this.deps.db.getRequirementsConversation(conversationId)) this.deps.db.upsertRequirementsMessage(reply);
			this.deps.bus.emit({
				kind: "requirements.message",
				message: { ...reply }
			});
			const latest = this.deps.db.getRequirementsConversation(conversationId);
			if (latest) this.emitConversation(latest);
			this.afterFilesChanged(conversation.repoPath);
		}
		return reply;
	}
	/**
	* Starts a repository survey: a new conversation whose first turn has the agent map the repository, write what it
	* does now as implemented requirements (the baseline), write the gaps as draft requirements, and ask about the
	* ones that matter most. `focus` is what the engineer wants looked at especially. Returns the conversation at
	* once, and the turn, which ends with the agent's reply.
	*/
	startSurvey(repoPath, focus = "", author = null) {
		const resolved = path.resolve(repoPath);
		this.assertRepo(resolved);
		if (!this.deps.keys.candidates().length) throw new Error("Add a working Anthropic API key in Settings to survey the repository.");
		if (this.surveys.has(resolved)) throw new Error("This repository is being surveyed already. Wait for that survey, or stop it.");
		const conversation = this.createConversation(resolved, author, "Repository survey");
		this.surveys.add(resolved);
		return {
			conversation,
			turn: this.send(conversation.id, surveyMessage(focus), author, [], { survey: true }).finally(() => this.surveys.delete(resolved))
		};
	}
	/**
	* Reads the commands a survey wrote, runs those that differ from the ones Kolebra checked before it (on a fresh
	* copy of the default branch, like the first checks), and keeps them on the project as suggestions for the
	* engineer to accept on the Projects page. A command the project sets itself, and the survey left as it is, is not
	* suggested. Returns a note for the end of the survey's reply, or null when there is nothing to suggest.
	*/
	async suggestCommands(repoPath, conversationId, defaultBranch, file, logDir, effective, before, signal, progress) {
		const proposed = readCommandsFile(file);
		if (!proposed) return null;
		const checkName = {
			setup: "setup",
			test: "test",
			testFile: "testFile",
			lint: "lint",
			ci: "build"
		};
		const changed = COMMAND_FIELDS.filter((f) => f in proposed && (proposed[f]?.command ?? "") !== effective.commands[f] && proposed[f]?.command);
		let after = null;
		if (changed.length && this.deps.worktrees) {
			progress(`check: the survey's commands: ${changed.map((f) => proposed[f].command).join("; ")}`);
			const command = (f) => proposed[f]?.command ?? effective.commands[f];
			after = await (this.deps.surveyChecks ?? runSurveyChecks)({
				repoPath,
				defaultBranch,
				worktrees: this.deps.worktrees,
				commands: {
					setup: command("setup"),
					build: command("ci"),
					test: command("test"),
					testFile: command("testFile"),
					lint: command("lint")
				},
				only: changed.filter((f) => f !== "setup").map((f) => checkName[f]),
				logDir: path.join(logDir, "suggested"),
				signal,
				progress
			});
		}
		if (!this.deps.store.get().repos.find((r) => r.repoPath.trim() && path.resolve(r.repoPath) === path.resolve(repoPath))) return null;
		const items = [];
		for (const f of COMMAND_FIELDS) {
			if (!(f in proposed)) continue;
			const p = proposed[f];
			const command = p?.command ?? null;
			if (effective.from[f] === "project" && command === effective.commands[f]) continue;
			if (command === null && !effective.commands[f]) continue;
			const result = (changed.includes(f) ? after : before)?.checks.find((c) => c.name === checkName[f]);
			items.push({
				field: f,
				command,
				why: p?.why ?? "",
				check: command === null ? "not_checked" : commandCheck(result),
				detail: command === null ? "the repository has no such command" : result?.note ?? (result ? `${result.outcome.replace(/_/g, " ")}${result.exitCode !== null ? `, exit ${result.exitCode}` : ""}` : "not checked")
			});
		}
		if (!items.length) return null;
		const suggestions = {
			at: (/* @__PURE__ */ new Date()).toISOString(),
			conversationId,
			commit: (after ?? before)?.commit ?? null,
			items
		};
		this.deps.store.update((s) => {
			const r = s.repos.find((x) => x.repoPath.trim() && path.resolve(x.repoPath) === path.resolve(repoPath));
			if (r) r.suggestedCommands = suggestions;
		});
		this.deps.bus.emit({
			kind: "settings.updated",
			settings: this.deps.store.get()
		});
		const label = {
			setup: "install",
			test: "test",
			testFile: "one-file test",
			lint: "lint",
			ci: "build"
		};
		const word = {
			works: "works",
			fails: "runs, and fails",
			does_not_run: "does not run here",
			not_checked: "not checked"
		};
		return [
			"**Commands suggested for this project** (from Kolebra, after checking each on a fresh copy of the default branch):",
			...items.map((i) => `- ${label[i.field]}: ${i.command ? `\`${i.command}\` — ${word[i.check]}` : "none"}${i.why ? ` (${i.why})` : ""}`),
			"",
			"Accept them on the Projects page, where they wait beside the project's commands."
		].join("\n");
	}
	/** Whether the repository is being surveyed now. */
	surveying(repoPath) {
		return this.surveys.has(path.resolve(repoPath));
	}
	stop(conversationId) {
		this.turns.get(conversationId)?.abort();
	}
	/**
	* A conversation written out as one Markdown document to share with a colleague, with a copy of the project's
	* requirements as they are now when asked for. Nothing is sent anywhere: the window copies it, saves it, or hands
	* it to the system's share menu.
	*/
	shareConversation(conversationId, opts) {
		const conversation = this.getConversation(conversationId);
		if (!conversation) throw new Error("That conversation no longer exists.");
		const project = projectAt$1(this.deps.store.get(), conversation.repoPath);
		const folder = path.basename(conversation.repoPath.replace(/[\\/]+$/, ""));
		return {
			markdown: conversationMarkdown({
				projectName: project?.jiraProjectKey ? `${project.jiraProjectKey} · ${folder}` : folder,
				conversation,
				messages: this.listMessages(conversationId),
				questions: this.questions.list(conversationId),
				snapshot: opts.includeRequirements ? this.snapshot(conversation.repoPath) : null
			}, opts),
			fileName: shareFileName(project?.jiraProjectKey || folder, conversation.title)
		};
	}
	/** Writes the project's requirements, conversations and attachments into one bundle file at `target`. */
	async exportBundle(repoPath, target) {
		return exportBundle(this.bundleDeps(), this.project(repoPath), target);
	}
	/** What importing the bundle at `file` into the project would do. Nothing is written. */
	async previewBundle(repoPath, file) {
		return previewBundle(this.bundleDeps(), this.project(repoPath), file);
	}
	/** Imports the bundle at `file` into the project: see ./bundle for what is added, replaced and left alone. */
	async importBundle(repoPath, file, opts) {
		const project = this.project(repoPath);
		if (this.deps.db.listRequirementsConversations(project.repoPath).some((c) => this.turns.has(c.id))) throw new Error("The agent is answering in one of this project's conversations. Wait for it, or stop it, before importing.");
		return importBundle(this.bundleDeps(), project, file, opts);
	}
	/** A file name for the project's bundle. */
	bundleFileName(repoPath) {
		return bundleFileName(this.project(repoPath));
	}
	bundleDeps() {
		return {
			db: this.deps.db,
			bus: this.deps.bus,
			folder: (repoPath) => this.folder(repoPath),
			attachmentsDir: (space) => this.attachmentStore.readableDir(space),
			space: (repoPath) => this.projectSpace(repoPath),
			writtenBy: this.deps.product ?? {
				app: "Kolebra",
				version: "0"
			}
		};
	}
	/** The project a folder is, or an error saying it is none. */
	project(repoPath) {
		const project = projectAt$1(this.deps.store.get(), repoPath);
		if (!project) throw new Error(`${repoPath} is not one of the projects here.`);
		return project;
	}
	snapshot(repoPath) {
		const resolved = path.resolve(repoPath);
		const dir = this.folder(resolved);
		const { requirements, problems } = readRequirements(dir);
		const links = this.deps.db.listRequirementTickets(resolved);
		return {
			repoPath: resolved,
			docsDir: dir,
			requirements: requirements.map((r) => {
				const mine = links.filter((l) => l.requirementId === r.id);
				const isTest = (l) => l.kind === "test" || r.status === "implemented";
				const link = mine.filter((l) => !isTest(l)).at(-1) ?? null;
				const test = mine.filter(isTest).at(-1) ?? null;
				const toLink = (l) => ({
					sourceId: l.sourceId,
					key: l.ticketKey,
					url: l.ticketUrl,
					createdAt: l.createdAt,
					stale: l.contentHash !== r.hash
				});
				return {
					...r,
					ticket: link ? toLink(link) : null,
					testTicket: test ? toLink(test) : null
				};
			}),
			problems
		};
	}
	/** Stops every turn, for shutdown. */
	stopAll() {
		for (const a of this.turns.values()) a.abort();
	}
	conversation(id) {
		const c = this.deps.db.getRequirementsConversation(id);
		if (!c) throw new Error("That conversation no longer exists.");
		return c;
	}
	withBusy(c) {
		return {
			...c,
			busy: this.turns.has(c.id)
		};
	}
	emitConversation(c) {
		this.deps.bus.emit({
			kind: "requirements.conversation",
			conversation: this.withBusy(c)
		});
	}
	/** The project's space in the attachment store. */
	projectSpace(repoPath) {
		return projectSpace(repoPath, this.repoMapping(repoPath)?.jiraProjectKey);
	}
	/** The project's repository settings, when the folder is one of them. */
	repoMapping(repoPath) {
		return this.deps.store.get().repos.find((r) => r.repoPath.trim() && path.resolve(r.repoPath) === path.resolve(repoPath));
	}
	sessionDir(conversationId) {
		return path.join(this.deps.store.requirementsSessionsDir, conversationId);
	}
	/** The project's requirements folder, in the factory's own data, never in the repository. */
	folder(repoPath) {
		return requirementsFolder({
			projectsRoot: () => this.deps.store.projectsRoot,
			settings: () => this.deps.store.get()
		}, repoPath);
	}
	assertRepo(repoPath) {
		if (!repoPath.trim() || !fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) throw new Error(`The repository folder ${repoPath || "(not set)"} does not exist.`);
	}
	/** After the agent may have written files: the index follows the files, and the page re-reads them. */
	afterFilesChanged(repoPath) {
		try {
			const dir = this.folder(repoPath);
			writeIndex(dir, readRequirements(dir).requirements);
		} catch (err) {
			this.deps.bus.toast("error", `Could not write the requirements index: ${err.message}`);
		}
		this.deps.bus.emit({
			kind: "requirements.changed",
			repoPath: path.resolve(repoPath)
		});
	}
};
/** A conversation's title from its first message: its first line, cut short. */
/** The file a survey writes the repository's commands to, in its checks folder. */
var COMMANDS_FILE = "commands.json";
/**
* The commands file a survey wrote: by field, a command with why, or null for a command the repository has none of.
* A field it left out is absent. Null when there is no file, or it cannot be read as such.
*/
function readCommandsFile(file) {
	let raw;
	try {
		raw = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const keys = {
		setup: "setup",
		install: "setup",
		build: "ci",
		ci: "ci",
		test: "test",
		test_file: "testFile",
		testFile: "testFile",
		lint: "lint"
	};
	const out = {};
	for (const [k, v] of Object.entries(raw)) {
		const field = keys[k];
		if (!field) continue;
		if (v === null) {
			out[field] = {
				command: null,
				why: ""
			};
			continue;
		}
		const command = typeof v === "string" ? v : v && typeof v === "object" && typeof v.command === "string" ? v.command : null;
		const why = v && typeof v === "object" && typeof v.why === "string" ? v.why : "";
		out[field] = {
			command: command?.trim() || null,
			why
		};
	}
	return out;
}
/** Where each command the checks ran came from, in words, for the survey's context. */
function sourcesOfCommands(effective) {
	const word = (f) => effective.from[f] === "project" ? "the project's setting" : effective.from[f] === "detected" ? `detected: ${effective.detected[f]}` : effective.from[f] === "none" ? effective.detected[f] ?? "none" : "Kolebra's default";
	return {
		setup: word("setup"),
		build: word("ci"),
		test: word("test"),
		testFile: word("testFile"),
		lint: word("lint")
	};
}
function surveyBudget(pipeline) {
	const cap = pipeline.surveyMaxBudgetUsd;
	return typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? cap : 20;
}
/** The message a survey starts with, as the conversation shows it. */
function surveyMessage(focus) {
	const parts = ["Survey this repository: write down what it does now as the baseline, find the gaps, and ask me about the ones that matter most."];
	if (focus.trim()) parts.push(`What to look at especially:\n${focus.trim()}`);
	return parts.join("\n\n");
}
/**
* The message a hand-off is sent as, and kept as in the conversation: who handed it off, the summary of what was
* settled (if given), and the transcript as it was given.
*/
function handoffMessage(transcript, summary, from, opts = {}) {
	const parts = [opts.later ? `Hand-off from ${from}: the transcript of a later conversation about the application, held since the messages above, to carry these requirements on from.` : `Hand-off from ${from}: the transcript of a conversation about the application, to turn into requirements.`];
	if (summary?.trim()) parts.push(`What was settled, in brief:\n${summary.trim()}`);
	parts.push(`Transcript:\n${transcript.trim()}`);
	return parts.join("\n\n");
}
function titleFrom(text) {
	const line = text.trim().split("\n")[0].trim().replace(/\s+/g, " ");
	return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line || UNTITLED;
}
// src/main/settings/placement.ts
/**
* Kolebra's data sits beside the applications it works on, never inside one, so that deleting it leaves nothing of
* Kolebra in an application, and nothing Kolebra keeps is ever committed with it. Each of Kolebra's folders that
* would lie inside a project's repository, in a sentence; empty when every one lies outside them.
*/
function foldersInsideApplications(settings, dataDirectory) {
	const folders = [
		["Kolebra's data folder", dataDirectory],
		["The sandbox folder", settings.pipeline.worktreeRoot],
		["The attachments folder", settings.pipeline.attachmentsDirectory],
		["The workflows folder", settings.pipeline.workflowsDirectory],
		...settings.sources.filter((s) => s.kind === "folder" && s.enabled).map((s) => [`The ticket folder of the source "${s.name}"`, s.path])
	];
	const out = [];
	for (const repo of settings.repos) {
		const app = resolved(repo.repoPath);
		if (!app) continue;
		for (const [what, folder] of folders) {
			const f = resolved(folder);
			if (f && inside(app, f)) out.push(`${what} (${folder.trim()}) is inside the application at ${repo.repoPath.trim()}: Kolebra's data stays beside the applications, so choose a folder outside it.`);
		}
	}
	return out;
}
/** Throws, saying which folders and why, when one of Kolebra's folders would lie inside an application. */
function assertFoldersBesideApplications(settings, dataDirectory) {
	const problems = foldersInsideApplications(settings, dataDirectory);
	if (problems.length) throw new Error(problems.join(" "));
}
/** The folder with links resolved, through the part of it that exists so far; null for none given. */
function resolved(folder) {
	const t = folder?.trim();
	if (!t) return null;
	let existing = path.resolve(t);
	const rest = [];
	while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
		rest.unshift(path.basename(existing));
		existing = path.dirname(existing);
	}
	try {
		return path.join(fs.realpathSync.native(existing), ...rest);
	} catch {
		return path.resolve(t);
	}
}
function inside(root, p) {
	const rel = path.relative(root, p);
	return rel === "" || !rel.startsWith("..") && !path.isAbsolute(rel);
}
// src/shared/projectFolder.ts
/**
* The folder a new project is made in, from the name typed for it: spaces become hyphens, so the repository path has
* none for a command or tool to trip over. "Payments Platform" is made in "Payments-Platform". The README keeps the
* name as typed.
*/
function projectFolderName(name) {
	return name.trim().replace(/\s+/g, "-");
}
// src/main/projects/create.ts
/** Project keys as Jira writes them: a capital letter, then capitals, digits or underscores. */
var PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;
/** The full path the project would be made at, or null while the name or folder is missing. Spaces become hyphens. */
function newProjectPath(input) {
	const name = projectFolderName(input.name);
	const parent = input.parentDir.trim();
	return name && parent ? path.join(parent, name) : null;
}
/** Why the input can't be made into a project, checking nothing on disk. Null when it looks fine. */
function newProjectProblem(input, existing) {
	const name = input.name.trim();
	const key = input.projectKey.trim();
	if (!name) return "Give the project a name.";
	if (name === "." || name === ".." || /[/\\:]/.test(name)) return "The name becomes a folder name, so it can't contain / \\ or :.";
	if (!input.parentDir.trim()) return "Choose the folder to make the project in.";
	if (!path.isAbsolute(input.parentDir.trim())) return "The location must be a full path.";
	if (!key) return "Give the project a key, such as PLAT.";
	if (!PROJECT_KEY_PATTERN.test(key)) return "The project key must start with a capital letter and hold only capitals, digits and underscores.";
	if (existing.some((r) => r.jiraProjectKey.toUpperCase() === key)) return `A repository already has the project key ${key}.`;
	if (!input.defaultBranch.trim()) return "Give the default branch a name, such as main.";
	const target = newProjectPath(input);
	if (existing.some((r) => r.repoPath.trim() && path.resolve(r.repoPath.trim()) === path.resolve(target))) return `${target} is already a repository here.`;
	return null;
}
/**
* Makes a new git repository for the project, with a README in a first commit on its default branch (the factory
* branches every ticket from that commit), then adds it to the repositories in settings. Nothing is added when any
* step fails, and a folder this made is removed again.
*/
async function createProject(store, input) {
	const settings = store.get();
	const problem = newProjectProblem(input, settings.repos);
	if (problem) throw new Error(problem);
	const parent = input.parentDir.trim();
	const target = newProjectPath(input);
	const branch = input.defaultBranch.trim();
	const key = input.projectKey.trim();
	if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) throw new Error(`The folder ${parent} doesn't exist.`);
	if ((await git(parent, [
		"check-ref-format",
		"--branch",
		branch
	], { allowFailure: true })).code !== 0) throw new Error(`"${branch}" can't be a git branch name.`);
	assertFoldersBesideApplications({
		...settings,
		repos: [...settings.repos, { repoPath: target }]
	}, store.dataDirectory);
	const existed = fs.existsSync(target);
	if (existed) {
		if (!fs.statSync(target).isDirectory()) throw new Error(`${target} is a file, not a folder.`);
		if (fs.readdirSync(target).length) throw new Error(`${target} already exists and isn't empty. Choose another name or location.`);
	}
	try {
		fs.mkdirSync(target, { recursive: true });
		await git(target, ["init", "-q"]);
		await git(target, [
			"symbolic-ref",
			"HEAD",
			`refs/heads/${branch}`
		]);
		fs.writeFileSync(path.join(target, "README.md"), readme(input.name.trim(), input.description.trim()));
		await git(target, ["add", "README.md"]);
		await git(target, [
			...await commitIdentity(target),
			"commit",
			"-q",
			"-m",
			"Start the project"
		]);
	} catch (e) {
		if (existed) for (const f of fs.readdirSync(target)) fs.rmSync(path.join(target, f), {
			recursive: true,
			force: true
		});
		else fs.rmSync(target, {
			recursive: true,
			force: true
		});
		throw e;
	}
	const repo = {
		id: randomUUID(),
		jiraProjectKey: key,
		repoPath: target,
		defaultBranch: branch,
		testCommand: null,
		lintCommand: null,
		ciCommand: null,
		shipCommand: null,
		gitRemote: null
	};
	return {
		repo: projectAt$1(store.update((s) => {
			s.repos.push(repo);
		}), target) ?? repo,
		settings: store.get()
	};
}
function readme(name, description) {
	return `# ${name}\n${description ? `\n${description}\n` : ""}`;
}
// src/main/projects/add.ts
/** A path with every symbolic link resolved, so a link can't lead outside an allowed folder. Null when it doesn't exist. */
function realPath(p) {
	try {
		return fs.realpathSync.native(p);
	} catch {
		return null;
	}
}
/** Whether `p` is `root` or inside it, both taken as they are (resolve links first). */
function within(root, p) {
	const rel = path.relative(root, p);
	return rel === "" || !rel.startsWith("..") && !path.isAbsolute(rel);
}
/** The folder of `folders` the repository lies in, links resolved; null when it lies in none. */
function allowedFolderFor(folders, repoPath) {
	const real = realPath(repoPath);
	if (!real) return null;
	for (const f of folders) {
		const root = realPath(f.trim());
		if (root && within(root, real)) return f;
	}
	return null;
}
/**
* Adds an existing git repository to the factory's projects, as the Projects page does, after checking it: a full
* path to the root of a git repository with at least one commit, not a project already, with a free project key and
* a default branch that exists. Returns the project as saved.
*/
async function addExistingRepository(store, input) {
	const given = input.repoPath.trim();
	if (!given || !path.isAbsolute(given)) throw new Error("Give the repository's full path.");
	const real = realPath(given);
	if (!real || !fs.statSync(real).isDirectory()) throw new Error(`There is no folder at ${given}.`);
	const top = await git(real, ["rev-parse", "--show-toplevel"], { allowFailure: true });
	if (top.code !== 0) throw new Error(`${given} is not a git repository.`);
	if (realPath(top.stdout.trim()) !== real) throw new Error(`${given} is inside the git repository ${top.stdout.trim()}: give the repository's root.`);
	if ((await git(real, [
		"rev-parse",
		"--verify",
		"--quiet",
		"HEAD"
	], { allowFailure: true })).code !== 0) throw new Error(`${given} has no commits yet: tickets branch from a commit, so commit something first.`);
	const settings = store.get();
	const taken = settings.repos.find((r) => r.repoPath.trim() && realPath(r.repoPath.trim()) === real);
	if (taken) throw new Error(`${given} is a project already${taken.jiraProjectKey ? `, with the key ${taken.jiraProjectKey}` : ""}.`);
	const key = input.projectKey.trim().toUpperCase();
	if (!PROJECT_KEY_PATTERN.test(key)) throw new Error("The project key must start with a capital letter and hold only capitals, digits and underscores, such as SHOP.");
	if (settings.repos.some((r) => r.jiraProjectKey.toUpperCase() === key)) throw new Error(`A project already has the key ${key}.`);
	const branch = input.defaultBranch?.trim() || await detectDefaultBranch(real);
	if (!branch) throw new Error("The default branch couldn't be worked out (no branch is checked out, and the remote names none): say which with default_branch.");
	if ((await git(real, [
		"rev-parse",
		"--verify",
		"--quiet",
		`refs/heads/${branch}`
	], { allowFailure: true })).code !== 0) throw new Error(`The repository has no branch "${branch}". Tickets branch from the default branch, so it must exist here.`);
	const repo = {
		jiraProjectKey: key,
		repoPath: real,
		defaultBranch: branch,
		testCommand: input.testCommand?.trim() || null,
		lintCommand: input.lintCommand?.trim() || null,
		ciCommand: input.ciCommand?.trim() || null,
		shipCommand: null,
		gitRemote: await readGitRemote(real)
	};
	assertFoldersBesideApplications({
		...settings,
		repos: [...settings.repos, repo]
	}, store.dataDirectory);
	return projectAt$1(store.update((s) => {
		s.repos.push(repo);
	}), real) ?? repo;
}
/**
* Checks the default branch of each project being saved against its repository, so a run never fails on a branch
* that does not exist. A project that is new, or points at a new folder, gets the branch its repository uses when the
* one given is not there (the Projects page starts a new row at "main"), with a note saying so. A project whose
* branch was changed to one that does not exist stops the save, with the branches it has. Projects that did not
* change, and folders that are not git repositories, are left as they are.
*/
async function settleDefaultBranches(prior, next) {
	const notes = [];
	const repos = [];
	for (const repo of next) {
		const dir = repo.repoPath.trim();
		const branch = repo.defaultBranch.trim();
		const was = prior.find((p) => p.repoPath.trim() && dir && path.resolve(p.repoPath) === path.resolve(dir));
		const changed = !was || was.defaultBranch.trim() !== branch;
		const isRepo = dir && fs.existsSync(path.join(dir, ".git"));
		if (!changed || !isRepo) {
			repos.push(repo);
			continue;
		}
		if (branch && (await git(dir, [
			"rev-parse",
			"--verify",
			"--quiet",
			`${branch}^{commit}`
		], { allowFailure: true })).code === 0) {
			repos.push(repo);
			continue;
		}
		const name = repo.jiraProjectKey.trim() || path.basename(dir);
		if (!was) {
			const detected = await detectDefaultBranch(dir);
			if (detected) {
				repos.push({
					...repo,
					defaultBranch: detected
				});
				notes.push(`${name}: the repository has no branch "${branch}", so its default branch is set to "${detected}".`);
				continue;
			}
			repos.push(repo);
			continue;
		}
		const branches = (await git(dir, [
			"for-each-ref",
			"--format=%(refname:short)",
			"refs/heads"
		], { allowFailure: true })).stdout.split("\n").map((b) => b.trim()).filter(Boolean);
		throw new Error(`${name}: the repository has no branch "${branch}"${branches.length ? `; its branches are ${branches.map((b) => `"${b}"`).join(", ")}` : ""}. Nothing was saved.`);
	}
	return {
		repos,
		notes
	};
}
/**
* A repository's default branch: the branch the remote's HEAD names when it exists here; else main or master,
* whichever the repository has (the one checked out when it has both, main when neither is); else the branch checked
* out, which in a repository with no commits yet is the one `git init` named. Null when no branch is checked out.
*/
async function detectDefaultBranch(repoPath) {
	const remote = await git(repoPath, [
		"symbolic-ref",
		"--quiet",
		"--short",
		"refs/remotes/origin/HEAD"
	], { allowFailure: true });
	const fromRemote = remote.code === 0 ? remote.stdout.trim().replace(/^origin\//, "") : "";
	const hasBranch = async (b) => (await git(repoPath, [
		"rev-parse",
		"--verify",
		"--quiet",
		`refs/heads/${b}`
	], { allowFailure: true })).code === 0;
	if (fromRemote && await hasBranch(fromRemote)) return fromRemote;
	const head = await git(repoPath, [
		"symbolic-ref",
		"--quiet",
		"--short",
		"HEAD"
	], { allowFailure: true });
	const checkedOut = head.code === 0 ? head.stdout.trim() : "";
	const usual = [];
	for (const b of ["main", "master"]) if (await hasBranch(b)) usual.push(b);
	if (usual.includes(checkedOut)) return checkedOut;
	return usual[0] ?? (checkedOut || null);
}
/**
* The default branch a folder entered on the Projects page should start with: the repository's own (see
* detectDefaultBranch) when the folder is the root of a git repository, even one with no commits yet; null when it
* isn't one, or isn't there.
*/
async function defaultBranchOfFolder(folder) {
	const given = folder.trim();
	if (!given || !path.isAbsolute(given)) return null;
	const real = realPath(given);
	if (!real || !fs.statSync(real).isDirectory()) return null;
	const top = await git(real, ["rev-parse", "--show-toplevel"], { allowFailure: true });
	if (top.code !== 0 || realPath(top.stdout.trim()) !== real) return null;
	return detectDefaultBranch(real);
}
// src/main/agentAccess/tools.ts
/** How long a tool waits for the Requirements Agent before handing back, unless asked otherwise: under the 60 seconds many clients allow a call. */
var DEFAULT_WAIT_SECONDS = 45;
var MAX_WAIT_SECONDS = 600;
/** The longest transcript a hand-off takes: about a hundred thousand tokens, leaving the agent room to work. */
var MAX_TRANSCRIPT_CHARACTERS = 4e5;
/** What the server tells a client in the standalone Elicitator: requirements only, handed to Kolebra as a bundle by a person. Kolebra's own are with its ticket tools. */
var ELICITATOR_INSTRUCTIONS = `This is the Kolebra Elicitator. It turns ideas into requirements: concrete, testable statements of what an application must do.
You talk to its Requirements Agent the way a person does on its Requirements page: you describe what an application must do, the agent asks questions, and it writes each requirement as a file in the project's requirements, which the Elicitator keeps itself (never in the repository).

How to work with it:
1. list_projects shows the projects you can reach. To start a new application, create_project (only when the Elicitator allows it). To bring in an existing repository, such as the one you are working in, add_repository (only from the folders the Elicitator allows).
2. start_requirements_conversation opens a conversation about one project; send_requirements_message carries it on.
   If you have already settled the ideas with a person in your own conversation, hand_off_conversation instead gives the agent that conversation's transcript: it writes the requirements the transcript settles as the baseline, keeps the rest as drafts, and carries the elicitation on from there with its next questions, which you answer with send_requirements_message.
   For a project whose repository already has code, survey_repository first has the agent map what the code does (the baseline, as implemented requirements) and find its gaps (as draft requirements); the conversation then goes on about the gaps.
3. Answer the agent's questions concretely. It marks a requirement "ready" once it is concrete and you have confirmed it. get_requirements shows each requirement and its status.
4. The Elicitator writes no tickets and no code. When the requirements you want are ready, tell the person: they export the project's requirements from the Elicitator as a bundle, which Kolebra imports and turns into tickets.

The agent's replies can take minutes. When a tool answers "still_answering", call wait_for_reply to keep waiting; nothing is lost meanwhile.`;
/**
* The factory's tools for outside agents, on a new server for one client session. Every call reads the settings
* afresh, so a project allowed or taken away in Settings applies to the next call.
*/
function buildFactoryMcpServer(deps, version) {
	/** With the factory's tickets, or the Elicitator alone. */
	const factory = Boolean(deps.tickets);
	const server = deps.tickets ? new McpServer({
		name: "kolebra",
		title: "Kolebra",
		version
	}, { instructions: deps.tickets.instructions }) : new McpServer({
		name: "kolebra-elicitator",
		title: "Kolebra Elicitator",
		version
	}, { instructions: ELICITATOR_INSTRUCTIONS });
	/** What to do once requirements are ready, at the end of a tool's `next`. */
	const whenReady = factory ? "propose_tickets" : "tell the person, who exports them from the Elicitator as a bundle for Kolebra";
	const clientName = () => {
		const info = server.server.getClientVersion();
		return info?.title?.trim() || info?.name?.trim() || "Outside agent";
	};
	const wait = z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe(`Seconds to wait for the answer before handing back (default ${DEFAULT_WAIT_SECONDS}, at most ${MAX_WAIT_SECONDS}).`);
	const project = z.string().min(1).describe("The project's key (such as SHOP) or its repository path, as list_projects shows them.");
	const conversationId = z.string().min(1).describe("The conversation's id, from start_requirements_conversation or list_requirements_conversations.");
	const attachments = z.array(z.object({
		name: z.string().min(1).describe("The file's name with its extension, such as checkout.png. The extension says what it is."),
		path: z.string().optional().describe("The file's full path on this computer. Best for large files such as videos."),
		data: z.string().optional().describe("The file's content, base64-encoded, when there is no path to give.")
	})).optional().describe(`Files that show what the application must do: screenshots and mock-ups (PNG, JPEG, GIF, WebP), PDFs (briefs, specifications, exported designs), screen recordings (MP4, MOV, WebM: the agent looks at still frames taken from them), and text files. Up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB each. Kolebra keeps them in its attachment store, and the requirement files cite them by their attachment:// address.`);
	const links = z.array(z.object({
		url: z.string().min(1).describe("The full address, starting with https://."),
		title: z.string().optional().describe("What it is, such as \"Checkout flow in Figma\".")
	})).optional().describe("Design links (Figma, prototypes, reference sites). The agent records them in the requirements and fetches them when they are public pages; for designs behind a sign-in, attach exported images or PDFs as well.");
	server.registerTool("list_projects", {
		title: "List projects",
		description: factory ? "The projects you can reach, with how far their requirements are and the ticket sources each one's tickets can be written to, whether you may create projects, and the folders you may add existing repositories from." : "The projects you can reach, with how far their requirements are, whether you may create projects, and the folders you may add existing repositories from.",
		inputSchema: {},
		annotations: { readOnlyHint: true }
	}, guard(async () => {
		const s = deps.store.get();
		return {
			projects: reachableProjects(s).map((r) => ({
				...projectView(deps, s, r),
				...factory ? { ticket_sources: sourcesOf(s, r.repoPath).filter((x) => x.enabled).map((x) => ({
					id: x.id,
					name: x.name,
					kind: x.kind
				})) } : {}
			})),
			can_create_projects: Boolean(s.agentAccess.createProjectsIn),
			can_add_repositories_from: s.agentAccess.addRepositoriesFrom ?? []
		};
	}));
	server.registerTool("create_project", {
		title: "Create a project",
		description: factory ? "Creates a new project for a new application: a git repository with a README in a first commit, added to Kolebra's projects with a folder ticket board of its own, and reachable by you at once. Only works when Kolebra allows outside agents to create projects." : "Creates a new project for a new application: a git repository with a README in a first commit, added to the Elicitator's projects and reachable by you at once. Only works when the Elicitator allows outside agents to create projects.",
		inputSchema: {
			name: z.string().min(1).describe("The application's name. It becomes the folder name, spaces as hyphens."),
			project_key: z.string().min(1).describe("The project's key, which its tickets carry: a capital letter, then capitals, digits or underscores, such as SHOP."),
			description: z.string().optional().describe("A sentence or two for the README."),
			default_branch: z.string().optional().describe("The branch of the first commit (default main).")
		}
	}, guard(async (args) => {
		const parentDir = deps.store.get().agentAccess.createProjectsIn;
		if (!parentDir) throw new Error("Kolebra does not let outside agents create projects. A person can turn that on in Settings, under Outside agents, or create the project and let you reach it.");
		const { repo } = await deps.createProject({
			name: args.name,
			parentDir,
			projectKey: args.project_key.trim().toUpperCase(),
			defaultBranch: args.default_branch?.trim() || "main",
			description: args.description ?? ""
		});
		deps.store.update((next) => {
			if (!next.agentAccess.repos.some((p) => samePath$1(p, repo.repoPath))) next.agentAccess.repos.push(repo.repoPath);
		});
		const saved = deps.store.get();
		deps.bus.emit({
			kind: "settings.updated",
			settings: saved
		});
		deps.bus.toast("info", `${clientName()} created the project ${repo.jiraProjectKey} in ${repo.repoPath}.`);
		if (!factory) return {
			project: projectView(deps, saved, repo),
			next: "start_requirements_conversation with this project's key."
		};
		const boards = sourcesOf(saved, repo.repoPath).map((x) => ({
			id: x.id,
			name: x.name,
			kind: x.kind,
			...x.kind === "folder" ? { folder: x.path } : {}
		}));
		return {
			project: projectView(deps, saved, repo),
			ticket_sources: boards,
			next: "start_requirements_conversation with this project's key; propose_tickets writes to its ticket board."
		};
	}));
	server.registerTool("add_repository", {
		title: "Add an existing repository",
		description: factory ? "Adds an existing git repository on this computer to Kolebra's projects, reachable by you at once: for example the repository you are working in, so Kolebra can survey it (survey_repository) and work tickets in it. Only for repositories in the folders Kolebra lets outside agents add from (list_projects shows them). The project gets a folder ticket board of its own as its ticket source, which a person can change in the project's settings." : "Adds an existing git repository on this computer to the Elicitator's projects, reachable by you at once: for example the repository you are working in, so the Elicitator can survey it (survey_repository). Only for repositories in the folders the Elicitator lets outside agents add from (list_projects shows them).",
		inputSchema: {
			repo_path: z.string().min(1).describe("The full path of the repository's root folder."),
			project_key: z.string().min(1).describe("The project's key, which its tickets will carry: a capital letter, then capitals, digits or underscores, such as SHOP. It must not be taken."),
			default_branch: z.string().optional().describe(`The branch ${factory ? "every ticket's branch starts from and merges back into" : "a survey reads and checks"}. Default: the branch the remote's HEAD names, else the one checked out.`),
			test_command: z.string().optional().describe(`How the repository runs its tests, such as "pytest". ${factory ? "Kolebra checks every ticket's work with it" : "A survey's checks run it"}. Default: the command detected in the repository, else the default (often npm test), so give it when the repository uses another.`),
			lint_command: z.string().optional().describe("How the repository lints, such as \"ruff check .\". Default: the command detected, else the default."),
			ci_command: z.string().optional().describe("The build or continuous integration command, such as \"make build\". Default: the command detected, else the default.")
		}
	}, guard(async (args) => {
		const folders = deps.store.get().agentAccess.addRepositoriesFrom ?? [];
		if (!folders.length) throw new Error("Kolebra does not let outside agents add repositories. A person can allow folders to add them from in Settings, under Outside agents, or add the repository on the Projects page and let you reach it.");
		if (!path.isAbsolute(args.repo_path.trim())) throw new Error("Give the repository's full path.");
		if (!allowedFolderFor(folders, args.repo_path.trim())) throw new Error(`${args.repo_path.trim()} is not in a folder outside agents may add repositories from: ${folders.join(", ")}. A person can allow more in Settings, under Outside agents.`);
		const repo = await addExistingRepository(deps.store, {
			repoPath: args.repo_path,
			projectKey: args.project_key,
			defaultBranch: args.default_branch,
			testCommand: args.test_command,
			lintCommand: args.lint_command,
			ciCommand: args.ci_command
		});
		const board = deps.tickets?.boardOf(repo) ?? null;
		deps.store.update((next) => {
			if (!next.agentAccess.repos.some((p) => samePath$1(p, repo.repoPath))) next.agentAccess.repos.push(repo.repoPath);
		});
		const saved = deps.store.get();
		deps.bus.emit({
			kind: "settings.updated",
			settings: saved
		});
		deps.bus.toast("info", `${clientName()} added the repository ${repo.repoPath} as the project ${repo.jiraProjectKey}${board ? ", with its Kolebra board" : ""}.`);
		const effective = projectCommands(saved, repo.repoPath);
		return {
			project: projectView(deps, saved, repo),
			commands: {
				test: effective.commands.test,
				test_file: effective.commands.testFile,
				lint: effective.commands.lint,
				ci: effective.commands.ci,
				detected_in_the_repository: COMMAND_FIELDS.filter((f) => effective.from[f] === "detected"),
				from_factory_defaults: COMMAND_FIELDS.filter((f) => effective.from[f] === "default")
			},
			...board ? { ticket_sources: [{
				id: board.id,
				name: board.name,
				kind: board.kind,
				folder: board.path
			}] } : {},
			next: board ? "survey_repository with this project's key, to map what the code does and find its gaps; once the gaps you want fixed are ready, propose_tickets writes to this project's ticket board." : `survey_repository with this project's key, to map what the code does and find its gaps; once the gaps you want fixed are ready, ${whenReady}.`
		};
	}));
	server.registerTool("list_requirements_conversations", {
		title: "List requirements conversations",
		description: "A project's conversations with the Requirements Agent, most recently active first.",
		inputSchema: { project },
		annotations: { readOnlyHint: true }
	}, guard(async (args) => {
		const repo = findProject(deps.store.get(), args.project);
		return { conversations: deps.requirements.listConversations(repo.repoPath).map(conversationView) };
	}));
	server.registerTool("start_requirements_conversation", {
		title: "Start a requirements conversation",
		description: "Opens a new conversation with the Requirements Agent about one project. It shows on Kolebra's Requirements page, where a person can follow and join it. With first_message, sends it and waits for the agent's reply as send_requirements_message does.",
		inputSchema: {
			project,
			title: z.string().optional().describe("A short title for the conversation. Default: the first message's first line."),
			first_message: z.string().optional().describe("What the application must do, in your own words."),
			attachments,
			links,
			wait_seconds: wait
		}
	}, guard(async (args, extra) => {
		const repo = findProject(deps.store.get(), args.project);
		const conversation = deps.requirements.createConversation(repo.repoPath, clientName(), args.title);
		const sent = toInputs(args.attachments, args.links);
		if (!args.first_message?.trim() && !sent.length) return {
			conversation: conversationView(conversation),
			next: "send_requirements_message with your first message."
		};
		return sendAndWait(deps, conversation.id, args.first_message ?? "", sent, clientName(), args.wait_seconds, extra);
	}));
	server.registerTool("hand_off_conversation", {
		title: "Hand off a conversation to the Requirements Agent",
		description: "Gives the Requirements Agent the transcript of a conversation you held with a person about an application, in a new conversation on Kolebra's Requirements page, or, with conversation_id, in an existing one (for a later conversation that carries an earlier hand-off on: the agent builds on what was agreed there, and the new transcript wins where it changes something). It writes a requirement file for everything the transcript settles (ready when settled concretely, draft otherwise) without asking first. Then, by default, it carries the elicitation on from that baseline: its reply names the files it wrote and asks its next few questions, as in any conversation. With then: \"list_questions\" it lists every open question at once instead. Either way, answer with send_requirements_message in the same conversation; a person can also carry it on from the Requirements page. Waits for the reply as send_requirements_message does.",
		inputSchema: {
			project: project.optional().describe("The project's key (such as SHOP) or its repository path, as list_projects shows them. Needed unless conversation_id is given."),
			conversation_id: z.string().min(1).optional().describe("Hand the transcript into this existing conversation instead of a new one, from an earlier hand_off_conversation or list_requirements_conversations."),
			transcript: z.string().min(1).max(MAX_TRANSCRIPT_CHARACTERS).describe("The conversation as it happened, oldest first, each turn labelled with who spoke (for example \"Person:\" and \"Assistant:\"). Include the whole discussion of the application, not only the conclusions: the agent tells what was agreed from what was only proposed."),
			summary: z.string().optional().describe("What you and the person settled, in brief: the decisions and what is out of scope. Optional; the transcript wins where they disagree."),
			title: z.string().optional().describe("A short title for a new conversation. Default: the summary's first line. Ignored with conversation_id."),
			then: z.enum(["continue", "list_questions"]).optional().describe("What the agent does once the baseline is written. \"continue\" (default): carries the elicitation on from it, asking the few questions that change the most, including about what the transcript never touched. \"list_questions\": lists every question the transcript left open, numbered and grouped by requirement, to answer in one go."),
			attachments,
			links,
			wait_seconds: wait
		}
	}, guard(async (args, extra) => {
		const from = clientName();
		let conversation;
		if (args.conversation_id) {
			conversation = conversationIn(deps, args.conversation_id);
			if (args.project && !samePath$1(findProject(deps.store.get(), args.project).repoPath, conversation.repoPath)) throw new Error("That conversation is about another project.");
		} else {
			if (!args.project) throw new Error("Say which project with project, or which existing conversation with conversation_id.");
			const repo = findProject(deps.store.get(), args.project);
			const title = args.title?.trim() || (args.summary?.trim() ? titleFrom(args.summary) : `Hand-off from ${from}`);
			conversation = deps.requirements.createConversation(repo.repoPath, from, title);
		}
		const later = deps.requirements.listMessages(conversation.id).length > 0;
		const out = await sendAndWait(deps, conversation.id, handoffMessage(args.transcript, args.summary, from, { later }), toInputs(args.attachments, args.links), from, args.wait_seconds, extra, { handoff: args.then ?? "continue" });
		return out.status === "answered" ? {
			...out,
			next: `Answer the agent's questions with send_requirements_message in this conversation, and carry on until the requirements you want are ready; then ${whenReady}.`
		} : out;
	}));
	server.registerTool("survey_repository", {
		title: "Survey a project's repository",
		description: `For a project whose repository already has code: the Requirements Agent maps the repository, with subagents for its areas, writes what the code does now as requirement files with status implemented (the baseline, never made tickets), writes the gaps it finds (defects, security problems, unfinished work, untested behaviour, cases not handled) as draft requirements with evidence, and replies with what it found and its first questions. It runs in a new conversation on Kolebra's Requirements page: answer with send_requirements_message, and once the gaps you want fixed are ready, ${whenReady}. A survey takes many minutes and spends up to the cap set in Kolebra's Settings (spending_cap_usd in the answer): expect still_answering, and follow with wait_for_reply.`,
		inputSchema: {
			project,
			focus: z.string().optional().describe("What to look at especially, such as an area of the code, a kind of gap, or what the application is meant to do. Optional."),
			wait_seconds: wait
		}
	}, guard(async (args, extra) => {
		const repo = findProject(deps.store.get(), args.project);
		const { conversation, turn } = deps.requirements.startSurvey(repo.repoPath, args.focus ?? "", clientName());
		turn.catch(() => void 0);
		const out = await awaitTurn(deps, conversation.id, turn, args.wait_seconds, extra);
		const survey = { spending_cap_usd: surveyBudget(deps.store.get().pipeline) };
		return out.status === "answered" ? {
			...out,
			...survey,
			next: `Answer the agent's questions with send_requirements_message in this conversation. get_requirements shows the baseline and the gaps; once the gaps you want fixed are ready, ${whenReady}.`
		} : {
			...out,
			...survey
		};
	}));
	server.registerTool("send_requirements_message", {
		title: "Send a message to the Requirements Agent",
		description: "Sends your message in a conversation and waits for the Requirements Agent's reply. The reply usually asks questions or confirms what it wrote down. When the agent takes longer than wait_seconds, the answer is still_answering: call wait_for_reply.",
		inputSchema: {
			conversation_id: conversationId,
			text: z.string().describe("Your message. May be empty when you only send attachments or links."),
			attachments,
			links,
			wait_seconds: wait
		}
	}, guard(async (args, extra) => {
		conversationIn(deps, args.conversation_id);
		return sendAndWait(deps, args.conversation_id, args.text, toInputs(args.attachments, args.links), clientName(), args.wait_seconds, extra);
	}));
	server.registerTool("wait_for_reply", {
		title: "Wait for the Requirements Agent's reply",
		description: "Waits for the reply the Requirements Agent is writing in a conversation, or returns its last reply when it is not answering.",
		inputSchema: {
			conversation_id: conversationId,
			wait_seconds: wait
		},
		annotations: { readOnlyHint: true }
	}, guard(async (args, extra) => {
		conversationIn(deps, args.conversation_id);
		return awaitTurn(deps, args.conversation_id, null, args.wait_seconds, extra);
	}));
	server.registerTool("get_requirements_conversation", {
		title: "Read a requirements conversation",
		description: "A conversation's messages, oldest first, including any a person wrote on the Requirements page.",
		inputSchema: {
			conversation_id: conversationId,
			last: z.number().int().min(1).optional().describe("Only the last this many messages.")
		},
		annotations: { readOnlyHint: true }
	}, guard(async (args) => {
		const conversation = conversationIn(deps, args.conversation_id);
		const messages = deps.requirements.listMessages(conversation.id);
		return {
			conversation: conversationView(conversation),
			messages: (args.last ? messages.slice(-args.last) : messages).map(messageView)
		};
	}));
	server.registerTool("stop_requirements_reply", {
		title: "Stop the Requirements Agent's reply",
		description: "Stops the reply the Requirements Agent is writing in a conversation. What it wrote to files so far stays.",
		inputSchema: { conversation_id: conversationId }
	}, guard(async (args) => {
		conversationIn(deps, args.conversation_id);
		deps.requirements.stop(args.conversation_id);
		return { stopped: true };
	}));
	server.registerTool("get_requirements", {
		title: "Read a project's requirements",
		description: "The project's requirement files as they are now: each one's id, status (draft, ready, or implemented: what the code does already, never made a ticket), dependencies, text, and the ticket written for it, if any.",
		inputSchema: {
			project,
			include_text: z.boolean().optional().describe("Include each requirement's text (default true).")
		},
		annotations: { readOnlyHint: true }
	}, guard(async (args) => {
		const repo = findProject(deps.store.get(), args.project);
		const snapshot = deps.requirements.snapshot(repo.repoPath);
		return {
			project: repo.jiraProjectKey,
			requirements: snapshot.requirements.map((r) => ({
				id: r.id,
				title: r.title,
				status: r.status,
				type: r.type,
				priority: r.priority,
				depends_on: r.dependsOn,
				file: r.file,
				...args.include_text === false ? {} : { text: r.body },
				ticket: r.ticket ? {
					key: r.ticket.key,
					url: r.ticket.url,
					changed_since: r.ticket.stale
				} : null,
				test_ticket: r.testTicket ? {
					key: r.testTicket.key,
					url: r.testTicket.url,
					changed_since: r.testTicket.stale
				} : null
			})),
			problems: snapshot.problems
		};
	}));
	deps.tickets?.register(server, {
		deps,
		clientName,
		wait,
		project
	});
	return server;
}
/** Sends the message, then waits for the reply as wait_for_reply does. */
/** The attachments and links of a tool call, as the service takes them. */
function toInputs(files, links) {
	return [...(files ?? []).map((f) => ({
		kind: "file",
		name: f.name,
		...f.path ? { path: f.path } : {},
		...f.data ? { data: f.data } : {}
	})), ...(links ?? []).map((l) => ({
		kind: "link",
		url: l.url,
		...l.title ? { title: l.title } : {}
	}))];
}
async function sendAndWait(deps, conversationId, text, inputs, author, waitSeconds, extra, opts = {}) {
	const turn = deps.requirements.send(conversationId, text, author, inputs, opts);
	const early = await Promise.race([turn.then(() => null), new Promise((r) => setImmediate(() => r(null)))]).catch((err) => err);
	if (early instanceof Error) throw early;
	return awaitTurn(deps, conversationId, turn, waitSeconds, extra);
}
/** Waits for the conversation's reply in progress (or `turn`), reporting progress as the agent works. */
async function awaitTurn(deps, conversationId, turn, waitSeconds, extra) {
	const busy = () => deps.requirements.getConversation(conversationId)?.busy ?? false;
	if (!turn && !busy()) return turnResult(deps, conversationId, deps.requirements.listMessages(conversationId).filter((m) => m.role === "agent").at(-1) ?? null, "answered");
	const progress = progressReporter(extra);
	let partial = null;
	let finished = () => void 0;
	const done = new Promise((resolve) => finished = resolve);
	const unsubscribe = deps.bus.subscribe((e) => {
		if (e.kind !== "requirements.message" || e.message.conversationId !== conversationId || e.message.role !== "agent") return;
		if (e.message.pending) {
			const before = partial;
			partial = e.message;
			const step = e.message.activity.length > (before?.activity.length ?? 0) ? e.message.activity.at(-1) : void 0;
			progress(step ?? (e.message.text ? `Writing its reply (${e.message.text.length} characters so far)` : "Thinking"));
		} else finished(e.message);
	});
	try {
		const reply = await Promise.race([
			turn ?? done,
			done,
			timeout(waitSeconds, extra.signal)
		]);
		if (reply) return turnResult(deps, conversationId, reply, reply.error === "stopped" ? "stopped" : reply.error ? "failed" : "answered");
		return {
			status: "still_answering",
			conversation_id: conversationId,
			partial_reply: partial?.text ?? "",
			next: "The Requirements Agent is still working. Call wait_for_reply with this conversation_id."
		};
	} finally {
		unsubscribe();
	}
}
function turnResult(deps, conversationId, reply, status) {
	const conversation = deps.requirements.getConversation(conversationId);
	const docs = (conversation ? deps.requirements.snapshot(conversation.repoPath) : null)?.requirements ?? [];
	const ready = docs.filter((r) => r.status === "ready");
	const notes = (deps.requirements.listMessages(conversationId).filter((m) => m.role === "user").at(-1)?.attachments ?? []).filter((a) => a.note).map((a) => `${a.name}: ${a.note}`);
	return {
		status: reply ? status : "no_reply_yet",
		conversation_id: conversationId,
		reply: reply?.text ?? "",
		error: reply?.error && reply.error !== "stopped" ? reply.error : null,
		files_written: reply?.files ?? [],
		...notes.length ? { attachment_notes: notes } : {},
		cost_usd: reply?.costUsd ?? 0,
		requirements: {
			total: docs.length,
			ready: ready.length,
			draft: docs.filter((r) => r.status === "draft").length,
			implemented: docs.filter((r) => r.status === "implemented").length,
			...deps.tickets ? { ready_without_ticket: ready.filter((r) => !r.ticket || r.ticket.stale).length } : {}
		}
	};
}
/** Resolves to null after the wait, or when the client cancels the call. */
function timeout(waitSeconds, signal) {
	const ms = Math.min(waitSeconds ?? DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS) * 1e3;
	return new Promise((resolve) => {
		const t = setTimeout(() => resolve(null), ms);
		signal.addEventListener("abort", () => (clearTimeout(t), resolve(null)), { once: true });
	});
}
/** Sends progress notifications when the client asked for them (it passed a progress token); otherwise does nothing. */
function progressReporter(extra) {
	const token = extra._meta?.progressToken;
	if (token === void 0) return () => void 0;
	let n = 0;
	let last = 0;
	return (message) => {
		const now = Date.now();
		if (now - last < 250) return;
		last = now;
		n += 1;
		extra.sendNotification({
			method: "notifications/progress",
			params: {
				progressToken: token,
				progress: n,
				message
			}
		}).catch(() => void 0);
	};
}
function samePath$1(a, b) {
	return path.resolve(a.trim()) === path.resolve(b.trim());
}
/** The projects outside agents may reach: the factory's projects that Settings lets them. */
function reachableProjects(s) {
	return s.repos.filter((r) => r.repoPath.trim() && s.agentAccess.repos.some((p) => samePath$1(p, r.repoPath)));
}
function mayWriteTickets(s, repoPath) {
	return s.agentAccess.writeTicketRepos.some((p) => samePath$1(p, repoPath)) && reachableProjects(s).some((r) => samePath$1(r.repoPath, repoPath));
}
/** The reachable project a key or path names. */
function findProject(s, ref) {
	const reachable = reachableProjects(s);
	const wanted = ref.trim();
	const found = reachable.find((r) => r.jiraProjectKey && r.jiraProjectKey.toUpperCase() === wanted.toUpperCase()) ?? (path.isAbsolute(wanted) ? reachable.find((r) => samePath$1(r.repoPath, wanted)) : void 0);
	if (found) return found;
	const names = reachable.map((r) => r.jiraProjectKey || r.repoPath);
	throw new Error(`No project you can reach is called ${wanted}. ${names.length ? `You can reach: ${names.join(", ")}.` : "You can't reach any project yet: a person must allow one in Kolebra's Settings, under Outside agents."}`);
}
function conversationIn(deps, id) {
	const c = deps.requirements.getConversation(id);
	if (!c || !reachableProjects(deps.store.get()).some((r) => samePath$1(r.repoPath, c.repoPath))) throw new Error("There is no conversation with that id in a project you can reach.");
	return c;
}
function projectView(deps, s, r) {
	let requirements = null;
	try {
		const docs = deps.requirements.snapshot(r.repoPath).requirements;
		const ready = docs.filter((d) => d.status === "ready");
		requirements = {
			total: docs.length,
			ready: ready.length,
			implemented: docs.filter((d) => d.status === "implemented").length,
			...deps.tickets ? { ready_without_ticket: ready.filter((d) => !d.ticket || d.ticket.stale).length } : {}
		};
	} catch {}
	return {
		key: r.jiraProjectKey,
		name: path.basename(r.repoPath),
		repository: r.repoPath,
		default_branch: r.defaultBranch,
		...deps.tickets ? { may_write_tickets: mayWriteTickets(s, r.repoPath) } : {},
		requirements
	};
}
function conversationView(c) {
	return {
		id: c.id,
		title: c.title,
		answering: c.busy,
		started_by: c.startedBy ?? "a person",
		cost_usd: c.costUsd,
		created_at: c.createdAt,
		updated_at: c.updatedAt
	};
}
function messageView(m) {
	return {
		from: m.role === "agent" ? "requirements_agent" : m.author ?? "a person",
		text: m.text,
		...m.pending ? { still_writing: true } : {},
		...m.files.length ? { files_written: m.files } : {},
		...m.attachments?.length ? { attachments: m.attachments.map((a) => a.kind === "link" ? {
			link: a.url,
			title: a.name
		} : {
			file: a.location,
			name: a.name,
			kind: a.kind,
			...a.frames.length ? { frames: a.frames.length } : {},
			...a.note ? { note: a.note } : {}
		}) } : {},
		...m.error && m.error !== "stopped" ? { error: m.error } : {},
		at: m.ts
	};
}
/** Runs a tool body, answering with its result as JSON, or with its error for the agent to read. */
function guard(fn) {
	return async (args, extra) => {
		try {
			const out = await fn(args, extra);
			return { content: [{
				type: "text",
				text: JSON.stringify(out, null, 2)
			}] };
		} catch (err) {
			return {
				isError: true,
				content: [{
					type: "text",
					text: err.message ?? String(err)
				}]
			};
		}
	};
}
// src/main/agentAccess/server.ts
/** The secret the access token is kept under. */
var AGENT_ACCESS_TOKEN = "agentAccessToken";
/** The largest request body read: room for an attachment at its largest, base64-encoded (a third bigger). */
var MAX_BODY_BYTES = Math.ceil(MAX_ATTACHMENT_BYTES * 1.4) + 1048576;
/** An agent counts as connected while it made a request this recently. Many clients just stop, without ending their session. */
var RECENT_MS = 6e5;
/** Sessions idle this long are ended; the agent starts a new one if it comes back. */
var IDLE_MS = 36e5;
/**
* The factory's Model Context Protocol server for outside agents: Streamable HTTP at http://127.0.0.1:<port>/mcp,
* running while the app is open and turned on in Settings. Only programs on this computer can reach it, every request
* must carry the access token, and requests whose Host is not this computer are refused (so a web page can't reach
* it through a rebound domain name).
*/
var AgentAccessServer = class {
	deps;
	http = null;
	port = null;
	error = null;
	sessions = /* @__PURE__ */ new Map();
	/** Settings changes are applied one after another. */
	applying = Promise.resolve();
	unsubscribe = null;
	sweeper = null;
	constructor(deps) {
		this.deps = deps;
	}
	/** Starts (or not) per the settings, and follows them as they change. */
	start() {
		if (!this.unsubscribe) this.unsubscribe = this.deps.store.onChange(() => void this.apply());
		return this.apply();
	}
	async stop() {
		this.unsubscribe?.();
		this.unsubscribe = null;
		await this.close();
	}
	status() {
		const port = this.port ?? this.deps.store.get().agentAccess.port;
		return {
			running: this.http !== null,
			url: `http://127.0.0.1:${port}/mcp`,
			token: this.token(),
			error: this.error,
			clients: [...new Set([...this.sessions.values()].filter((s) => s.open > 0 || Date.now() - s.lastSeen < RECENT_MS).map((s) => {
				const info = s.server.server.getClientVersion();
				return info?.title?.trim() || info?.name?.trim() || "Outside agent";
			}))]
		};
	}
	/** The access token, made the first time it is asked for. */
	token() {
		let token = this.deps.store.getSecret(AGENT_ACCESS_TOKEN);
		if (!token) {
			token = newToken();
			this.deps.store.setSecret(AGENT_ACCESS_TOKEN, token);
		}
		return token;
	}
	/** Replaces the token. Connected agents are disconnected: they must use the new one. */
	async regenerateToken() {
		this.deps.store.setSecret(AGENT_ACCESS_TOKEN, newToken());
		await this.closeSessions();
		this.emitStatus();
		return this.status();
	}
	apply() {
		this.applying = this.applying.then(async () => {
			const { enabled, port } = this.deps.store.get().agentAccess;
			if (!enabled) {
				if (this.http) await this.close();
				else if (this.error) this.error = null;
				else return;
			} else if (this.http && this.port === port) return;
			else {
				await this.close();
				await this.listen(port);
			}
			this.emitStatus();
		});
		return this.applying;
	}
	listen(port) {
		return new Promise((resolve) => {
			const http = createServer((req, res) => void this.handle(req, res));
			http.once("error", (err) => {
				this.error = err.code === "EADDRINUSE" ? `Port ${port} is in use by another program. Choose another port.` : err.message;
				this.http = null;
				this.port = null;
				resolve();
			});
			http.listen(port, "127.0.0.1", () => {
				this.http = http;
				this.port = port;
				this.error = null;
				this.sweeper = setInterval(() => void this.sweep(), 6e4);
				this.sweeper.unref();
				resolve();
			});
		});
	}
	async close() {
		if (this.sweeper) clearInterval(this.sweeper);
		this.sweeper = null;
		await this.closeSessions();
		const http = this.http;
		this.http = null;
		this.port = null;
		if (http) {
			http.closeAllConnections();
			await new Promise((resolve) => http.close(() => resolve()));
		}
	}
	async closeSessions() {
		const all = [...this.sessions.values()];
		this.sessions.clear();
		await Promise.all(all.map((s) => s.server.close().catch(() => void 0)));
	}
	/** Ends sessions idle for an hour, and tells the page when an agent stops counting as connected. */
	async sweep() {
		const before = this.status().clients.join("\n");
		const now = Date.now();
		for (const [id, s] of this.sessions) {
			if (s.open > 0 || now - s.lastSeen < IDLE_MS) continue;
			this.sessions.delete(id);
			await s.server.close().catch(() => void 0);
		}
		if (this.status().clients.join("\n") !== before) this.emitStatus();
	}
	emitStatus() {
		this.deps.bus.emit({
			kind: "agentAccess.status",
			status: this.status()
		});
	}
	async handle(req, res) {
		try {
			if (new URL(req.url ?? "/", "http://127.0.0.1").pathname !== "/mcp") return reply(res, 404, "Not found. Kolebra's server is at /mcp.");
			if (!this.hostAllowed(req.headers.host)) return reply(res, 403, "This server only answers requests addressed to 127.0.0.1 or localhost.");
			if (!this.authorized(req.headers.authorization)) return reply(res, 401, "Send Kolebra's access token as Authorization: Bearer <token>. It is shown in Kolebra's Settings, under Outside agents.");
			let body;
			if (req.method === "POST") {
				const parsed = await readJson(req);
				if (parsed === TOO_LARGE) return reply(res, 413, "The request is too large.");
				if (parsed === INVALID) return reply(res, 400, "The request body is not valid JSON.", -32700);
				body = parsed;
			}
			const sessionId = header(req.headers["mcp-session-id"]);
			if (sessionId) {
				const session = this.sessions.get(sessionId);
				if (!session) return reply(res, 404, "That session has ended. Connect again.", -32001);
				const wasRecent = Date.now() - session.lastSeen < RECENT_MS;
				session.lastSeen = Date.now();
				session.open += 1;
				if (!wasRecent) this.emitStatus();
				res.once("close", () => {
					session.open -= 1;
					session.lastSeen = Date.now();
				});
				return await session.transport.handleRequest(req, res, body);
			}
			if (req.method !== "POST" || !isInitializeRequest(body)) return reply(res, 400, "Start a session first with an initialize request.");
			const server = buildFactoryMcpServer(this.deps, this.deps.version);
			const transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: () => randomUUID(),
				onsessioninitialized: (id) => {
					this.sessions.set(id, {
						transport,
						server,
						lastSeen: Date.now(),
						open: 0
					});
					this.emitStatus();
				},
				onsessionclosed: (id) => {
					if (this.sessions.delete(id)) this.emitStatus();
				}
			});
			transport.onclose = () => {
				const id = transport.sessionId;
				if (id && this.sessions.delete(id)) this.emitStatus();
			};
			await server.connect(transport);
			await transport.handleRequest(req, res, body);
		} catch (err) {
			if (!res.headersSent) reply(res, 500, err.message ?? "Kolebra failed to answer.", -32603);
			else res.end();
		}
	}
	hostAllowed(host) {
		if (!host) return false;
		const name = host.replace(/:\d+$/, "").toLowerCase();
		return name === "127.0.0.1" || name === "localhost" || name === "[::1]";
	}
	authorized(header) {
		const match = /^Bearer\s+(.+)$/i.exec(header?.trim() ?? "");
		if (!match) return false;
		const given = Buffer.from(match[1].trim());
		const expected = Buffer.from(this.token());
		return given.length === expected.length && timingSafeEqual(given, expected);
	}
};
function newToken() {
	return `kf_${randomBytes(32).toString("base64url")}`;
}
function header(v) {
	return Array.isArray(v) ? v[0] : v;
}
/** A JSON-RPC error, which Model Context Protocol clients know how to read. */
function reply(res, status, message, code = -32e3) {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify({
		jsonrpc: "2.0",
		error: {
			code,
			message
		},
		id: null
	}));
}
var TOO_LARGE = Symbol("too large");
var INVALID = Symbol("invalid");
function readJson(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (c) => {
			size += c.length;
			if (size > MAX_BODY_BYTES) {
				resolve(TOO_LARGE);
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => {
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			} catch {
				resolve(INVALID);
			}
		});
		req.on("error", reject);
	});
}
// src/main/currency/exchangeRates.ts
/** Free, keyless daily rates from US dollars to about 160 currencies. Its terms ask for a link back, shown on the Currency card. */
var RATES_URL = "https://open.er-api.com/v6/latest/USD";
var DAY_MS = 864e5;
var HOUR_MS = 36e5;
var EMPTY = {
	rates: {},
	publishedAt: null,
	fetchedAt: null,
	error: null
};
/**
* Keeps US dollar exchange rates at most a day old while the chosen currency is converted automatically. Rates are
* fetched only then: with US dollars, or a rate typed by hand, nothing leaves the computer. A failed fetch keeps the
* last rates and tries again an hour later.
*/
var ExchangeRateService = class {
	deps;
	current;
	timer = null;
	lastAttempt = 0;
	inFlight = null;
	offSettings = null;
	fetch;
	now;
	constructor(deps) {
		this.deps = deps;
		this.fetch = deps.fetch ?? globalThis.fetch;
		this.now = deps.now ?? Date.now;
		this.current = this.load();
	}
	get() {
		return structuredClone(this.current);
	}
	start() {
		this.refreshIfDue();
		this.timer = setInterval(() => void this.refreshIfDue(), HOUR_MS);
		this.offSettings = this.deps.store.onChange(() => void this.refreshIfDue({ retryNow: true }));
	}
	stop() {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.offSettings?.();
		this.offSettings = null;
	}
	/** Whether automatic rates are in use and the last ones are missing or a day old. */
	needsRefresh() {
		const { code, autoUpdate } = this.deps.store.get().currency;
		if (code === "USD" || !autoUpdate) return false;
		const fetched = this.current.fetchedAt ? Date.parse(this.current.fetchedAt) : NaN;
		return !Number.isFinite(fetched) || this.now() - fetched >= DAY_MS || !(code in this.current.rates);
	}
	async refreshIfDue(opts = {}) {
		if (!this.needsRefresh()) return;
		if (!opts.retryNow && this.now() - this.lastAttempt < HOUR_MS) return;
		await this.refresh();
	}
	/** Fetches today's rates now. On failure the last rates stay, with the error noted. */
	refresh() {
		this.inFlight ??= this.doRefresh().finally(() => this.inFlight = null);
		return this.inFlight;
	}
	async doRefresh() {
		this.lastAttempt = this.now();
		try {
			const res = await this.fetch(RATES_URL, { signal: AbortSignal.timeout(15e3) });
			if (!res.ok) throw new Error(`the rate service answered ${res.status}`);
			const body = await res.json();
			if (body.result !== "success" || !body.rates) throw new Error(`the rate service said ${body["error-type"] ?? "no rates"}`);
			const rates = {};
			for (const [code, v] of Object.entries(body.rates)) if (typeof v === "number" && Number.isFinite(v) && v > 0) rates[code] = v;
			this.current = {
				rates,
				publishedAt: typeof body.time_last_update_unix === "number" ? (/* @__PURE__ */ new Date(body.time_last_update_unix * 1e3)).toISOString() : null,
				fetchedAt: new Date(this.now()).toISOString(),
				error: null
			};
			this.save();
		} catch (err) {
			const reason = err.name === "TimeoutError" ? "the rate service did not answer" : err.message;
			this.current = {
				...this.current,
				error: `Could not update exchange rates: ${reason}`
			};
		}
		this.deps.bus.emit({
			kind: "exchangeRates.updated",
			rates: this.get()
		});
		return this.get();
	}
	load() {
		try {
			const raw = JSON.parse(fs.readFileSync(this.deps.file, "utf8"));
			return {
				rates: raw.rates && typeof raw.rates === "object" ? raw.rates : {},
				publishedAt: raw.publishedAt ?? null,
				fetchedAt: raw.fetchedAt ?? null,
				error: null
			};
		} catch {
			return structuredClone(EMPTY);
		}
	}
	save() {
		try {
			fs.mkdirSync(path.dirname(this.deps.file), { recursive: true });
			const { error: _e, ...kept } = this.current;
			fs.writeFileSync(this.deps.file, JSON.stringify(kept, null, 2));
		} catch {}
	}
};
/** Texts longer than this many characters are stored apart, as artifacts. */
var DEFAULT_INLINE_LIMIT = 16384;
var PREVIEW_CHARS = 400;
var MONTH_FILE = /^(\d{4}-\d{2})\.jsonl(\.gz)?$/;
var HistoryJournal = class {
	opts;
	seqs = /* @__PURE__ */ new Map();
	opened = /* @__PURE__ */ new Set();
	now;
	inlineLimit;
	machine;
	constructor(opts) {
		this.opts = opts;
		this.now = opts.now ?? (() => /* @__PURE__ */ new Date());
		this.inlineLimit = opts.inlineLimit ?? DEFAULT_INLINE_LIMIT;
		this.machine = opts.machine ?? os.hostname();
	}
	/** The folder every history is kept in. */
	historyRoot() {
		return this.opts.root;
	}
	/** The folder of a project's history (the unassigned folder for null). */
	projectDir(projectId) {
		return path.join(this.opts.root, projectId || "_unassigned");
	}
	/**
	* Deletes a project's whole history: its journal, transcripts and stored texts. The one way a history is ever
	* removed, for a project whose data the engineer asked to delete for good. Never the factory's own.
	*/
	forget(projectId) {
		if (!projectId || projectId === "_unassigned" || path.basename(projectId) !== projectId || projectId.startsWith(".")) throw new Error("That is not a project's history.");
		const dir = this.projectDir(projectId);
		fs.rmSync(dir, {
			recursive: true,
			force: true
		});
		this.opened.delete(dir);
		this.seqs.delete(dir);
	}
	/** Adds an event to its project's history and returns it as written; null when it could not be written. */
	record(input) {
		try {
			const project = this.resolve(input);
			const projectId = project?.id || null;
			const dir = this.projectDir(projectId);
			this.open(dir, project);
			const at = this.now();
			const secrets = knownSecretValues(this.opts.secrets?.() ?? []);
			const event = {
				v: 1,
				seq: this.nextSeq(dir),
				ts: at.toISOString(),
				projectId,
				type: input.type
			};
			const occurred = toIso(input.occurredAt);
			if (occurred && occurred !== event.ts) event.occurredAt = occurred;
			if (input.actor) event.actor = input.actor;
			const links = compactLinks(input.links);
			if (links) event.links = links;
			if (input.data !== void 0) event.data = this.prepare(dir, input.data, secrets);
			fs.appendFileSync(path.join(dir, "journal", `${event.ts.slice(0, 7)}.jsonl`), `${JSON.stringify(event)}\n`);
			return event;
		} catch (err) {
			this.opts.onError?.(err);
			return null;
		}
	}
	/**
	* Stores a text apart, once by its content, with secrets removed, and returns how to refer to it. For texts the
	* caller wants kept apart whatever their length, such as a plan.
	*/
	storeArtifact(projectId, text) {
		const dir = this.projectDir(projectId);
		this.open(dir, projectId ? projectById(this.opts.settings(), projectId) : null);
		return this.artifact(dir, removeSecrets(text, knownSecretValues(this.opts.secrets?.() ?? [])));
	}
	/** Whether the project's earlier events were imported already. */
	hasEarlier(projectId) {
		return fs.existsSync(path.join(this.projectDir(projectId), "journal", EARLIER_FILE));
	}
	/**
	* Writes what happened in a project before its history was kept (imported from Kolebra's database) as the
	* journal's earlier file, once: the events in the order they happened, numbered from -(n-1) up to 0 so that they come
	* before the history's first event, each with when it happened as its time and when it was imported. Secrets are
	* removed and long texts stored apart, as for every event. Returns how many were written; throws when the project
	* has its earlier file already.
	*/
	writeEarlier(projectId, inputs) {
		const dir = this.projectDir(projectId);
		const file = path.join(dir, "journal", EARLIER_FILE);
		if (fs.existsSync(file)) throw new Error("This project's earlier events were imported already.");
		this.open(dir, projectById(this.opts.settings(), projectId) ?? { id: projectId });
		const secrets = knownSecretValues(this.opts.secrets?.() ?? []);
		const importedAt = this.now().toISOString();
		const timed = inputs.map((input, i) => ({
			input,
			i,
			at: toIso(input.occurredAt)
		})).filter((x) => !!x.at).sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : a.i - b.i);
		const lines = timed.map(({ input, at }, i) => {
			const event = {
				v: 1,
				seq: i - timed.length + 1,
				ts: at,
				projectId,
				type: input.type
			};
			if (input.actor) event.actor = input.actor;
			const links = compactLinks(input.links);
			if (links) event.links = links;
			if (input.data !== void 0) event.data = this.prepare(dir, input.data, secrets);
			event.imported = importedAt;
			return JSON.stringify(event);
		});
		fs.writeFileSync(`${file}.tmp`, zlib.gzipSync(Buffer.from(lines.length ? `${lines.join("\n")}\n` : "", "utf8")));
		fs.renameSync(`${file}.tmp`, file);
		return lines.length;
	}
	/**
	* Records what changed in the projects themselves between two saves of the settings: added (again), changed key,
	* folder or remote, removed. Keeps each project's project.json up to date. With no `previous` (at start-up), only
	* makes sure every project has its folder.
	*/
	syncProjects(previous, next) {
		const before = new Map((previous?.repos ?? []).filter((r) => r.id).map((r) => [r.id, r]));
		for (const repo of next.repos) {
			if (!repo.id) continue;
			const dir = this.projectDir(repo.id);
			const old = before.get(repo.id);
			before.delete(repo.id);
			if (!previous) {
				this.touch(dir, repo);
				continue;
			}
			if (!old) {
				const again = previous.formerProjects?.some((f) => f.id === repo.id) ?? false;
				this.record({
					projectId: repo.id,
					type: again ? "project.added_again" : "project.added",
					data: identity(repo)
				});
				continue;
			}
			const changes = {};
			if (old.jiraProjectKey !== repo.jiraProjectKey) changes.key = {
				from: old.jiraProjectKey,
				to: repo.jiraProjectKey
			};
			if (old.repoPath !== repo.repoPath) changes.folder = {
				from: old.repoPath,
				to: repo.repoPath
			};
			if ((old.gitRemote ?? null) !== (repo.gitRemote ?? null)) changes.remote = {
				from: old.gitRemote ?? null,
				to: repo.gitRemote ?? null
			};
			if (Object.keys(changes).length) {
				this.touch(dir, repo);
				this.record({
					projectId: repo.id,
					type: "project.changed",
					data: {
						changes,
						machine: this.machine
					}
				});
			}
		}
		for (const gone of before.values()) this.record({
			projectId: gone.id,
			type: "project.removed",
			data: identity(gone)
		});
	}
	resolve(input) {
		const settings = this.opts.settings();
		if (input.projectId) return projectById(settings, input.projectId) ?? { id: input.projectId };
		if (input.repoPath) return projectAt$1(settings, input.repoPath);
		return null;
	}
	/**
	* The first time a project's folder is used by this process: makes it, writes or updates project.json, gzips the
	* months before this one, and marks where recording started when the journal is new.
	*/
	open(dir, project) {
		if (this.opened.has(dir)) return;
		fs.mkdirSync(path.join(dir, "journal"), { recursive: true });
		this.opened.add(dir);
		const files = this.monthFiles(dir);
		const fresh = files.length === 0;
		for (const f of files.filter((f) => f.endsWith(".jsonl"))) endLine(path.join(dir, "journal", f));
		if (project?.jiraProjectKey !== void 0) this.writeProjectFile(dir, project);
		this.compact(dir);
		if (fresh) {
			const at = this.now().toISOString();
			const started = {
				v: 1,
				seq: this.nextSeq(dir),
				ts: at,
				projectId: project?.id || null,
				type: "history.started",
				actor: "factory"
			};
			if (project?.jiraProjectKey !== void 0) started.data = identity(project);
			fs.appendFileSync(path.join(dir, "journal", `${at.slice(0, 7)}.jsonl`), `${JSON.stringify(started)}\n`);
		}
	}
	/** Opens the folder if it isn't, and brings project.json up to date. */
	touch(dir, repo) {
		if (!this.opened.has(dir)) this.open(dir, repo);
		else this.writeProjectFile(dir, repo);
	}
	writeProjectFile(dir, repo) {
		const file = path.join(dir, "project.json");
		const at = this.now().toISOString();
		let current = null;
		try {
			current = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch {
			current = null;
		}
		const next = {
			v: 1,
			id: repo.id ?? path.basename(dir),
			jiraProjectKey: repo.jiraProjectKey,
			gitRemote: repo.gitRemote ?? null,
			checkouts: {
				...current?.checkouts ?? {},
				...repo.repoPath?.trim() ? { [this.machine]: repo.repoPath.trim() } : {}
			},
			createdAt: current?.createdAt ?? at,
			updatedAt: current?.updatedAt ?? at
		};
		if (current && JSON.stringify({
			...current,
			updatedAt: ""
		}) === JSON.stringify({
			...next,
			updatedAt: ""
		})) return;
		next.updatedAt = at;
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
		fs.renameSync(tmp, file);
	}
	/** The journal's month files, oldest first. */
	monthFiles(dir) {
		const journal = path.join(dir, "journal");
		if (!fs.existsSync(journal)) return [];
		return fs.readdirSync(journal).filter((f) => MONTH_FILE.test(f)).sort();
	}
	/** Gzips every month file before the current month's. */
	compact(dir) {
		const current = this.now().toISOString().slice(0, 7);
		for (const f of this.monthFiles(dir)) {
			const m = MONTH_FILE.exec(f);
			if (m[2] || m[1] >= current) continue;
			const plain = path.join(dir, "journal", f);
			const gz = `${plain}.gz`;
			if (fs.existsSync(gz)) continue;
			fs.writeFileSync(`${gz}.tmp`, zlib.gzipSync(fs.readFileSync(plain)));
			fs.renameSync(`${gz}.tmp`, gz);
			fs.rmSync(plain);
		}
	}
	/** The project's next sequence number: one more than the last one written, found once per process. */
	nextSeq(dir) {
		let last = this.seqs.get(dir);
		if (last === void 0) {
			last = 0;
			const files = this.monthFiles(dir);
			for (const month of [...new Set(files.map((f) => f.slice(0, 7)))].reverse()) {
				const seqs = files.filter((f) => f.startsWith(month)).map((f) => lastSeq(path.join(dir, "journal", f)) ?? 0);
				last = Math.max(0, ...seqs);
				if (last) break;
			}
		}
		this.seqs.set(dir, last + 1);
		return last + 1;
	}
	/** The data with secrets removed from every text, and long texts stored apart. */
	prepare(dir, data, secrets) {
		const seen = /* @__PURE__ */ new WeakSet();
		const walk = (v) => {
			if (typeof v === "string") {
				const clean = removeSecrets(v, secrets);
				return clean.length > this.inlineLimit ? this.artifact(dir, clean) : clean;
			}
			if (v instanceof Date) return v.toISOString();
			if (v instanceof Error) return {
				error: v.name,
				message: walk(v.message),
				...v.stack ? { stack: walk(v.stack) } : {}
			};
			if (Array.isArray(v)) {
				if (seen.has(v)) return "[circular]";
				seen.add(v);
				return v.map(walk);
			}
			if (v && typeof v === "object") {
				if (seen.has(v)) return "[circular]";
				seen.add(v);
				return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== void 0).map(([k, x]) => [k, walk(x)]));
			}
			if (typeof v === "bigint") return v.toString();
			if (typeof v === "function" || typeof v === "symbol") return void 0;
			return v;
		};
		return walk(data);
	}
	artifact(dir, text) {
		const hash = createHash("sha256").update(text, "utf8").digest("hex");
		const file = path.join(dir, "artifacts", hash.slice(0, 2), `${hash}.gz`);
		if (!fs.existsSync(file)) {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(`${file}.tmp`, zlib.gzipSync(Buffer.from(text, "utf8")));
			fs.renameSync(`${file}.tmp`, file);
		}
		return {
			artifact: `sha256:${hash}`,
			bytes: Buffer.byteLength(text, "utf8"),
			preview: text.slice(0, PREVIEW_CHARS)
		};
	}
};
function readLines(file) {
	const raw = fs.readFileSync(file);
	return (file.endsWith(".gz") ? zlib.gunzipSync(raw).toString("utf8") : raw.toString("utf8")).split("\n").filter((l) => l.trim());
}
/** Adds a line end to a file whose last line has none. */
function endLine(file) {
	const size = fs.statSync(file).size;
	if (!size) return;
	const fd = fs.openSync(file, "r");
	const last = Buffer.alloc(1);
	try {
		fs.readSync(fd, last, 0, 1, size - 1);
	} finally {
		fs.closeSync(fd);
	}
	if (last[0] !== 10) fs.appendFileSync(file, "\n");
}
/** The sequence number of the last whole event in a month file; null when it has none. */
function lastSeq(file) {
	const lines = readLines(file);
	for (let i = lines.length - 1; i >= 0; i--) try {
		const seq = JSON.parse(lines[i]).seq;
		if (typeof seq === "number") return seq;
	} catch {}
	return null;
}
function toIso(v) {
	if (!v) return void 0;
	const d = v instanceof Date ? v : new Date(v);
	return Number.isNaN(d.getTime()) ? void 0 : d.toISOString();
}
function compactLinks(links) {
	if (!links) return void 0;
	const out = Object.fromEntries(Object.entries(links).filter(([, v]) => v !== null && v !== void 0 && v !== ""));
	return Object.keys(out).length ? out : void 0;
}
function identity(repo) {
	return {
		key: repo.jiraProjectKey,
		folder: repo.repoPath,
		remote: repo.gitRemote ?? null
	};
}
// src/main/history/recorder.ts
/**
* Turns what the factory does into each project's history. Most of it is announced on the event bus, and the
* recorder listens there: runs, workflow steps, tickets, Engineer Reviews, groups and their plans and code reviews,
* conversations, proposals, merges, spend, settings. Two things come to it directly: the engine's run events, in
* full (the bus carries tool calls cut short, for the interface), and the requirement files, which agents write into
* the repository without committing them, so their versions are kept here.
*
* Things that change over time (a run, a ticket, a group) are recorded whole the first time the recorder sees them,
* then as what changed, field by field. A text that only grew (a reply being written) is recorded as what was added.
* Whether a thing was recorded already is kept per project in seen.json, so a restart doesn't record every ticket
* again; a thing that changed while the factory was closed is recorded whole.
*/
/**
* Fields that change on every save, or with every log line, or when the same review is announced again after a
* restart: left out of what changed, kept in the whole record.
*/
var VOLATILE = /* @__PURE__ */ new Set([
	"updatedAt",
	"syncedAt",
	"hourly",
	"samples",
	"lastSeen",
	"count",
	"createdAt"
]);
/** How much of each text in an agent's tool call the journal keeps; the agent's transcript has it whole. */
var TOOL_PREVIEW_CHARS = 500;
var HistoryRecorder = class {
	deps;
	/** The last version recorded of each thing, by "kind:id". */
	last = /* @__PURE__ */ new Map();
	/** Per project folder: the hash of the last version recorded of each thing, as kept in seen.json. */
	seen = /* @__PURE__ */ new Map();
	dirty = /* @__PURE__ */ new Set();
	flushTimer = null;
	ticketKeys = /* @__PURE__ */ new Map();
	/** Each run's command output being gathered, by run id. */
	output = /* @__PURE__ */ new Map();
	constructor(deps) {
		this.deps = deps;
	}
	/** Listens to the bus; returns how to stop. */
	attach(bus) {
		const off = bus.subscribe((e) => {
			try {
				this.onEvent(e);
			} catch (err) {
				console.warn("Recording an event in the project history failed:", err);
			}
		});
		return () => {
			off();
			this.flush();
		};
	}
	/**
	* A run event from the engine. An agent's tool call is kept as a short preview (the journal is the timeline: which
	* tool, on what, when), marked as kept in full in the agent's transcript, which holds it under its toolUseId (the
	* step's transcript is found by the run and the step).
	* A command's output, which streams in many small pieces, is gathered and recorded once the command is done.
	*/
	runEvent(run, ev) {
		if (ev.type === "check.output") return this.gatherOutput(run, ev);
		this.flushOutput(run.id);
		if (ev.type === "run.started") {
			const ticket = this.deps.db.getTicket(run.ticketId);
			if (ticket) this.deps.journal.record({
				repoPath: run.repoPath,
				type: "run.ticket",
				actor: "factory",
				links: this.runLinks(run),
				data: ticket
			});
		}
		const inTranscript = ev.type === "agent.tool_use" || ev.type === "agent.tool_result";
		this.deps.journal.record({
			repoPath: run.repoPath,
			type: ev.type,
			actor: runEventActor(ev.type, ev.payload),
			links: {
				...this.runLinks(run),
				nodeId: ev.nodeId
			},
			data: inTranscript ? {
				...preview(ev.payload, TOOL_PREVIEW_CHARS),
				inTranscript: true
			} : ev.payload
		});
	}
	/** Something only the history keeps, about a run: a plan as it was written, or as it stood when the branch was finished. */
	note(run, type, nodeId, data) {
		this.flushOutput(run.id);
		this.deps.journal.record({
			repoPath: run.repoPath,
			type,
			actor: type.startsWith("plan.") ? "agent" : "factory",
			links: {
				...this.runLinks(run),
				nodeId
			},
			data
		});
	}
	/** Adds a piece of a command's output; a new command (its "$ command" line) or another step ends the one before. */
	gatherOutput(run, ev) {
		const chunk = typeof ev.payload.chunk === "string" ? ev.payload.chunk : "";
		const header = /^\$ (.*)\n?$/.exec(chunk);
		let buf = this.output.get(run.id);
		if (buf && (header || buf.nodeId !== ev.nodeId)) {
			this.flushOutput(run.id);
			buf = void 0;
		}
		if (!buf) {
			buf = {
				run,
				nodeId: ev.nodeId,
				command: header ? header[1].trim() : null,
				startedAt: ev.ts,
				chunks: []
			};
			this.output.set(run.id, buf);
			if (header) return;
		}
		buf.chunks.push(chunk);
	}
	/** Records a run's gathered command output, if any, as one event: the command and its whole output. */
	flushOutput(runId) {
		const buf = this.output.get(runId);
		if (!buf) return;
		this.output.delete(runId);
		this.deps.journal.record({
			repoPath: buf.run.repoPath,
			type: "check.output",
			actor: "factory",
			links: {
				...this.runLinks(buf.run),
				nodeId: buf.nodeId
			},
			occurredAt: buf.startedAt,
			data: {
				command: buf.command,
				output: buf.chunks.join(""),
				pieces: buf.chunks.length
			}
		});
	}
	/**
	* Keeps the version of each requirement file that changed since it was last recorded, and notes the ones removed.
	* Called when the factory hears the files changed, and once per project at start-up.
	*/
	requirementFiles(repoPath) {
		const project = projectAt$1(this.deps.settings(), repoPath);
		if (!project?.id || !this.deps.projectsRoot) return;
		const dir = requirementsFolder({
			projectsRoot: this.deps.projectsRoot,
			settings: this.deps.settings
		}, repoPath);
		const seen = this.seenFor(project.id);
		for (const [key, hash] of [...seen]) {
			const old = /^requirementFile:docs\/requirements\/([^/]+)$/.exec(key);
			if (!old) continue;
			const moved = `requirementFile:requirements/${old[1]}`;
			if (!seen.has(moved)) this.markSeen(project.id, moved, hash);
			this.markSeen(project.id, key, null);
		}
		const present = /* @__PURE__ */ new Set();
		const files = fs.existsSync(dir) ? listFiles$1(dir) : [];
		for (const file of files) {
			const rel = ["requirements", ...path.relative(dir, file).split(path.sep)].join("/");
			const key = `requirementFile:${rel}`;
			present.add(key);
			let text;
			try {
				text = fs.readFileSync(file, "utf8");
			} catch {
				continue;
			}
			const hash = sha256(text);
			if (seen.get(key) === hash) continue;
			this.record({
				repoPath,
				type: "requirements.file",
				actor: "agent",
				data: {
					file: rel,
					change: seen.has(key) ? "changed" : "added",
					text
				}
			});
			this.markSeen(project?.id ?? null, key, hash);
		}
		for (const key of [...seen.keys()].filter((k) => k.startsWith("requirementFile:") && !present.has(k))) {
			this.record({
				repoPath,
				type: "requirements.file",
				data: {
					file: key.slice(16),
					change: "removed"
				}
			});
			this.markSeen(project?.id ?? null, key, null);
		}
	}
	/** Records the command output still being gathered, and writes seen.json for every project whose record changed. */
	flush() {
		for (const runId of [...this.output.keys()]) this.flushOutput(runId);
		if (this.flushTimer) clearTimeout(this.flushTimer);
		this.flushTimer = null;
		for (const dir of this.dirty) try {
			const map = this.seen.get(dir);
			if (!map) continue;
			fs.mkdirSync(dir, { recursive: true });
			const file = path.join(dir, "seen.json");
			fs.writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(map)));
			fs.renameSync(`${file}.tmp`, file);
		} catch (err) {
			console.warn("Writing the project history's seen.json failed:", err);
		}
		this.dirty.clear();
	}
	/**
	* Forgets a project whose data is being deleted for good, before its history folder goes: what was recorded of it
	* is not written back, and nothing gathered for its runs is recorded after.
	*/
	forget(projectId, things = {}) {
		const dir = this.deps.journal.projectDir(projectId);
		this.seen.delete(dir);
		this.dirty.delete(dir);
		for (const id of things.runIds ?? []) {
			this.output.delete(id);
			this.last.delete(`run:${id}`);
		}
		for (const id of things.ticketIds ?? []) {
			this.ticketKeys.delete(id);
			this.last.delete(`ticket:${id}`);
		}
		for (const id of things.groupIds ?? []) this.last.delete(`group:${id}`);
		for (const id of things.conversationIds ?? []) this.last.delete(`conversation:${id}`);
	}
	onEvent(e) {
		const settings = this.deps.settings();
		switch (e.kind) {
			case "run.updated": return this.thing("run", e.run.id, e.run, {
				repoPath: e.run.repoPath,
				links: this.runLinks(e.run)
			});
			case "node.updated": {
				const run = this.deps.db.getRun(e.node.runId);
				return this.thing("node", e.node.id, e.node, {
					repoPath: run?.repoPath ?? null,
					links: {
						...run ? this.runLinks(run) : { runId: e.node.runId },
						nodeId: e.node.nodeId,
						nodeExecutionId: e.node.id
					}
				});
			}
			case "ticket.updated": return this.ticket(e.ticket, settings);
			case "tickets.replaced":
				for (const t of e.tickets) this.ticket(t, settings);
				return;
			case "gate.pending": {
				const { ticket: _ticket, run: _run, ...gate } = e.gate;
				return this.thing("gate", `${e.gate.runId}:${e.gate.nodeId}`, gate, {
					repoPath: e.gate.run.repoPath,
					links: {
						...this.runLinks(e.gate.run),
						nodeId: e.gate.nodeId
					},
					type: "gate.pending"
				});
			}
			case "gate.resolved": {
				const run = this.deps.db.getRun(e.runId);
				this.record({
					repoPath: run?.repoPath ?? null,
					type: "gate.resolved",
					links: {
						...run ? this.runLinks(run) : { runId: e.runId },
						nodeId: e.nodeId
					}
				});
				return;
			}
			case "chain.updated": {
				const target = this.deps.db.getTicket(e.chain.targetTicketId);
				return this.thing("chain", e.chain.id, e.chain, {
					repoPath: target ? ticketRepoPath(target, settings) : null,
					links: {
						chainId: e.chain.id,
						ticketId: e.chain.targetTicketId
					}
				});
			}
			case "group.updated": return this.thing("group", e.group.id, e.group, {
				repoPath: e.group.repoPath,
				links: { groupId: e.group.id }
			});
			case "requirements.conversation": return this.thing("conversation", e.conversation.id, e.conversation, {
				repoPath: e.conversation.repoPath,
				links: { conversationId: e.conversation.id }
			});
			case "requirements.message": {
				const m = e.message;
				const conversation = this.deps.db.getRequirementsConversation(m.conversationId);
				return this.thing("message", m.id, m, {
					repoPath: conversation?.repoPath ?? null,
					links: { conversationId: m.conversationId },
					actor: m.role === "agent" ? "agent" : m.author ? "outside_agent" : "engineer",
					type: "requirements.message"
				});
			}
			case "requirements.changed": return this.requirementFiles(e.repoPath);
			case "requirements.agentProposal": return this.thing("proposal", e.proposal.id, e.proposal, {
				repoPath: e.proposal.repoPath,
				actor: "outside_agent"
			});
			case "diagnosis.message": {
				const m = e.message;
				const run = this.deps.db.getRun(m.runId);
				return this.thing("diagnosisMessage", m.id, m, {
					repoPath: run?.repoPath ?? null,
					links: run ? this.runLinks(run) : { runId: m.runId },
					actor: m.role === "agent" ? "agent" : "engineer",
					type: "diagnosis.message"
				});
			}
			case "diagnosis.status": {
				const run = this.deps.db.getRun(e.runId);
				this.record({
					repoPath: run?.repoPath ?? null,
					type: "diagnosis.status",
					links: run ? this.runLinks(run) : { runId: e.runId },
					data: {
						busy: e.busy,
						costUsd: e.costUsd
					}
				});
				return;
			}
			case "ticketCreator.progress":
				this.record({
					repoPath: e.repoPath,
					type: "ticketCreator.progress",
					actor: "agent",
					data: { message: e.message }
				});
				return;
			case "mergeAll.progress":
				this.record({
					repoPath: e.repoPath,
					type: "mergeAll.progress",
					data: { message: e.message }
				});
				return;
			case "mergeAll.gate":
				this.record({
					repoPath: e.repoPath,
					type: "mergeAll.gate",
					data: e.report
				});
				return;
			case "handoffScript.progress":
				this.record({
					type: "handoffScript.progress",
					data: { message: e.message }
				});
				return;
			case "sources.migrationProgress": {
				const source = settings.sources.find((s) => s.id === e.sourceId);
				const owner = source ? sourceProject(source, settings.repos) : null;
				this.record({
					repoPath: owner?.repoPath ?? null,
					type: "sources.migrationProgress",
					data: {
						sourceId: e.sourceId,
						done: e.done,
						total: e.total,
						message: e.message
					}
				});
				return;
			}
			case "logs.issue": return this.thing("logIssue", e.issue.id, e.issue, { repoPath: e.issue.repoPath });
			case "spend.updated":
				this.record({
					repoPath: e.repoPath,
					type: "spend",
					data: e.entry ?? null
				});
				return;
			case "settings.updated": return this.thing("settings", "factory", factorySettings(e.settings), {
				repoPath: null,
				deep: true
			});
			case "lanes.updated": return this.thing("workflows", "factory", { workflows: e.lanes }, {
				repoPath: null,
				deep: true
			});
			case "toast":
				this.record({
					type: "notice",
					actor: "factory",
					data: {
						level: e.level,
						message: e.message
					}
				});
				return;
			default: return;
		}
	}
	ticket(t, settings) {
		this.ticketKeys.set(t.id, t.key);
		this.thing("ticket", t.id, t, {
			repoPath: ticketRepoPath(t, settings),
			links: {
				ticketId: t.id,
				ticketKey: t.key
			}
		});
	}
	/**
	* Records a thing: whole the first time (or when it changed while the factory was closed), else what changed.
	* Nothing is recorded when only volatile fields changed.
	*/
	thing(kind, id, value, opts) {
		const key = `${kind}:${id}`;
		const projectId = (opts.repoPath ? projectAt$1(this.deps.settings(), opts.repoPath) : null)?.id ?? null;
		const hash = sha256(JSON.stringify(stable(value)));
		const previous = this.last.get(key);
		const type = opts.type ?? kind;
		if (!previous) {
			this.last.set(key, structuredClone(value));
			if (this.seenFor(projectId).get(key) === hash) return;
			this.record({
				projectId,
				repoPath: opts.repoPath,
				type: `${type}.recorded`,
				actor: opts.actor,
				links: opts.links,
				data: value
			});
			this.markSeen(projectId, key, hash);
			return;
		}
		const changes = opts.deep ? deepChanges(previous, value) : fieldChanges(previous, value);
		this.last.set(key, structuredClone(value));
		if (!changes) return;
		this.record({
			projectId,
			repoPath: opts.repoPath,
			type: `${type}.changed`,
			actor: opts.actor,
			links: opts.links,
			data: changes
		});
		this.markSeen(projectId, key, hash);
	}
	/**
	* Something the factory is about to delete, recorded in full in its project's history (deletes are announced by
	* the database and the log store, just before the record goes).
	*/
	deleted(d) {
		const settings = this.deps.settings();
		let repoPath = null;
		let links = {};
		let key;
		switch (d.kind) {
			case "ticket": {
				const t = d.record;
				repoPath = ticketRepoPath(t, settings);
				links = {
					ticketId: t.id,
					ticketKey: t.key
				};
				key = `ticket:${d.id}`;
				break;
			}
			case "group":
				repoPath = d.record.repoPath ?? null;
				links = { groupId: d.id };
				key = `group:${d.id}`;
				break;
			case "conversation":
				repoPath = d.record.conversation.repoPath ?? null;
				links = { conversationId: d.id };
				key = `conversation:${d.id}`;
				break;
			case "diagnosis": {
				const run = this.deps.db.getRun(d.record.runId);
				repoPath = run?.repoPath ?? null;
				links = run ? this.runLinks(run) : { runId: d.record.runId };
				key = `diagnosis:${d.id}`;
				break;
			}
			case "acceptedFailure":
				repoPath = d.record.repoPath;
				key = `acceptedFailure:${d.id}`;
				break;
			case "logIssue":
				repoPath = d.record.issue.repoPath ?? null;
				key = `logIssue:${d.id}`;
		}
		const project = repoPath ? projectAt$1(settings, repoPath) : null;
		this.record({
			projectId: project?.id ?? null,
			repoPath,
			type: `${d.kind}.deleted`,
			links,
			data: {
				id: d.id,
				record: d.record
			}
		});
		this.last.delete(key);
		this.markSeen(project?.id ?? null, key, null);
	}
	record(input) {
		this.deps.journal.record(input.projectId ? input : {
			...input,
			projectId: void 0
		});
	}
	runLinks(run) {
		let key = this.ticketKeys.get(run.ticketId);
		if (key === void 0) {
			key = this.deps.db.getTicket(run.ticketId)?.key ?? null;
			this.ticketKeys.set(run.ticketId, key);
		}
		return {
			runId: run.id,
			ticketId: run.ticketId,
			ticketKey: key,
			groupId: run.groupId ?? null,
			branch: run.branch
		};
	}
	seenFor(projectId) {
		const dir = this.deps.journal.projectDir(projectId);
		let map = this.seen.get(dir);
		if (!map) {
			map = /* @__PURE__ */ new Map();
			try {
				const raw = JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8"));
				for (const [k, v] of Object.entries(raw)) if (typeof v === "string") map.set(k, v);
			} catch {}
			this.seen.set(dir, map);
		}
		return map;
	}
	markSeen(projectId, key, hash) {
		const map = this.seenFor(projectId);
		if (hash === null) map.delete(key);
		else map.set(key, hash);
		this.dirty.add(this.deps.journal.projectDir(projectId));
		const wait = this.deps.flushMs ?? 2e3;
		if (wait <= 0) return this.flush();
		if (!this.flushTimer) {
			this.flushTimer = setTimeout(() => this.flush(), wait);
			this.flushTimer.unref?.();
		}
	}
};
/** A value with each long text cut to its first `max` characters, saying how much more the transcript holds. */
function preview(v, max) {
	if (typeof v === "string") return v.length <= max ? v : `${v.slice(0, max)}… (${v.length - max} more characters in the transcript)`;
	if (Array.isArray(v)) return v.map((x) => preview(x, max));
	if (isPlain(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, preview(x, max)]));
	return v;
}
function runEventActor(type, payload) {
	if (type.startsWith("agent.")) return "agent";
	if (type === "gate.decided") return payload.auto ? "factory" : "engineer";
	return "factory";
}
/** The settings that say how the factory works, without the projects (recorded in their own histories). */
function factorySettings(s) {
	const { repos: _repos, formerProjects: _former, ...rest } = s;
	return rest;
}
/**
* Top-level fields that changed, each as from and to; a text that only grew as what was added, a list that only grew
* as the items added. Null when nothing but volatile fields changed.
*/
function fieldChanges(before, after) {
	const out = {};
	for (const k of /* @__PURE__ */ new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (VOLATILE.has(k)) continue;
		const a = before[k];
		const b = after[k];
		if (JSON.stringify(stable(a)) === JSON.stringify(stable(b))) continue;
		if (typeof a === "string" && typeof b === "string" && a && b.startsWith(a)) out[k] = { appended: b.slice(a.length) };
		else if (Array.isArray(a) && Array.isArray(b) && a.length && b.length > a.length && JSON.stringify(stable(b.slice(0, a.length))) === JSON.stringify(stable(a))) out[k] = { added: b.slice(a.length) };
		else out[k] = {
			from: a ?? null,
			to: b ?? null
		};
	}
	return Object.keys(out).length ? out : null;
}
/** Every leaf that changed, by its path ("pipeline.model"), each as from and to. Lists are compared whole. */
function deepChanges(before, after, at = "") {
	const out = {};
	const walk = (a, b, p) => {
		if (JSON.stringify(stable(a)) === JSON.stringify(stable(b))) return;
		if (isPlain(a) && isPlain(b)) {
			for (const k of /* @__PURE__ */ new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[k], b[k], p ? `${p}.${k}` : k);
			return;
		}
		out[p || "(all)"] = {
			from: a ?? null,
			to: b ?? null
		};
	};
	walk(before, after, at);
	return Object.keys(out).length ? out : null;
}
function isPlain(v) {
	return !!v && typeof v === "object" && !Array.isArray(v);
}
/** A value with its object keys sorted, so equal values serialize the same. */
function stable(v) {
	if (Array.isArray(v)) return v.map(stable);
	if (isPlain(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]));
	return v;
}
function sha256(text) {
	return createHash("sha256").update(text, "utf8").digest("hex");
}
function listFiles$1(dir) {
	const out = [];
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) out.push(...listFiles$1(p));
		else if (e.isFile()) out.push(p);
	}
	return out.sort();
}
// src/main/appWindow.ts
/** The app's window, with its page loaded and kept alive. Links open in the system's browser. */
function createAppWindow(opts) {
	const win = new BrowserWindow({
		width: 1400,
		height: 900,
		minWidth: 960,
		minHeight: 600,
		title: opts.title,
		backgroundColor: "#0f1115",
		webPreferences: {
			preload: path.join(opts.here, "../preload/index.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true
		}
	});
	win.webContents.setWindowOpenHandler(({ url }) => {
		shell.openExternal(url);
		return { action: "deny" };
	});
	keepPageAlive(win, opts);
	loadPage(win, opts);
	return win;
}
function loadPage(win, opts) {
	if (win.isDestroyed()) return;
	const page = opts.page ?? "index.html";
	if (process.env.ELECTRON_RENDERER_URL) {
		const url = page === "index.html" ? process.env.ELECTRON_RENDERER_URL : new URL(page, `${process.env.ELECTRON_RENDERER_URL.replace(/\/$/, "")}/`).toString();
		win.loadURL(url).catch(() => void 0);
	} else win.loadFile(path.join(opts.here, "../renderer", page)).catch(() => void 0);
}
/** Reloads at most this many times a minute, so a page that keeps crashing does not reload forever. */
var MAX_RELOADS_PER_MINUTE = 3;
/**
* Brings the window's page back when it goes away (its renderer crashed or was killed) or fails to load (for example
* while Chromium restarts its network service). Work in the main process keeps going meanwhile; the page loads the
* whole state again.
*/
function keepPageAlive(win, opts) {
	const reloads = [];
	const reload = (why) => {
		const now = Date.now();
		while (reloads.length && now - reloads[0] > 6e4) reloads.shift();
		if (reloads.length >= MAX_RELOADS_PER_MINUTE) {
			console.error(`${opts.title}: the window's page ${why} again; not reloading it any more this minute.`);
			return;
		}
		reloads.push(now);
		console.error(`${opts.title}: the window's page ${why}; reloading it.`);
		setTimeout(() => loadPage(win, opts), 1e3);
	};
	win.webContents.on("render-process-gone", (_e, details) => {
		if (details.reason !== "clean-exit" && !opts.quitting()) reload(`went away (${details.reason})`);
	});
	win.webContents.on("did-fail-load", (_e, code, description, _url, isMainFrame) => {
		if (isMainFrame && code !== -3 && !opts.quitting()) reload(`failed to load (${description || code})`);
	});
}
// src/main/shellPath.ts
/**
* An app opened from the Finder, the Dock or a Linux launcher gets a short PATH (/usr/bin:/bin:…), not the one the
* person's terminal has: git may be there, but node, npm, pnpm, python and whatever else a project's install, build
* and test commands need usually are not. This asks the person's login shell for its PATH once, at start-up, and adds
* what it has to this process's, so the commands the app runs find what a terminal would.
*
* Only an installed app needs it (one started from a terminal already has the PATH). Windows apps get the whole PATH
* however they are opened. Nothing is changed when the shell can't be asked.
*/
async function adoptShellPath(opts = {}) {
	if (process.platform === "win32") return false;
	const found = await readShellPath(opts.shell ?? process.env.SHELL ?? (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh"), opts.timeoutMs ?? 5e3);
	if (!found) return false;
	const merged = mergePaths(found, process.env.PATH ?? "");
	if (merged === process.env.PATH) return false;
	process.env.PATH = merged;
	return true;
}
/** `first`'s folders, then those of `second` it lacks. */
function mergePaths(first, second) {
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const dir of [...first.split(path.delimiter), ...second.split(path.delimiter)]) {
		const d = dir.trim();
		if (!d || seen.has(d)) continue;
		seen.add(d);
		out.push(d);
	}
	return out.join(path.delimiter);
}
/** The PATH an interactive login shell has, between markers so whatever else its start-up files print is ignored. */
function readShellPath(shell, timeoutMs) {
	const mark = "__KOLEBRA_PATH__";
	return new Promise((resolve) => {
		execFile(shell, ["-ilc", `printf '%s%s%s' '${mark}' "$PATH" '${mark}'`], {
			timeout: timeoutMs,
			cwd: os.homedir(),
			env: {
				...process.env,
				TERM: "dumb"
			}
		}, (err, stdout) => {
			const m = new RegExp(`${mark}(.*?)${mark}`, "s").exec(String(stdout ?? ""));
			resolve(!m && err ? null : m?.[1]?.trim() || null);
		});
	});
}
// src/main/history/erase.ts
/**
* Erases every match of `pattern` from one history folder: its journal, transcripts, stored texts and its record of
* what it last saw. For a project whose data is deleted, from Kolebra's own history, which mentions it in passing
* (notices, settings as they changed); the project's own history is deleted whole.
*/
function eraseMatchesInHistory(dir, pattern) {
	const matcher = patternMatcher(pattern);
	const changed = eraseInHistory(dir, matcher);
	const seen = path.join(dir, "seen.json");
	if (fs.existsSync(seen)) try {
		const counted = { n: 0 };
		const next = rewrite(JSON.parse(fs.readFileSync(seen, "utf8")), matcher, /* @__PURE__ */ new Map(), counted);
		if (counted.n) {
			writeAtomic(seen, Buffer.from(JSON.stringify(next), "utf8"));
			changed.replacements += counted.n;
			changed.files++;
		}
	} catch {}
	return changed;
}
function patternMatcher(pattern) {
	const all = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
	return {
		inLine: () => true,
		count: (s) => s.match(all)?.length ?? 0,
		replace: (s) => s.replace(all, ERASED)
	};
}
function eraseInHistory(dir, matcher) {
	let replacements = 0;
	let files = 0;
	const moved = /* @__PURE__ */ new Map();
	for (const file of listFiles(path.join(dir, "artifacts")).filter((f) => /[0-9a-f]{64}\.gz$/.test(f))) {
		const content = zlib.gunzipSync(fs.readFileSync(file)).toString("utf8");
		const n = matcher.count(content);
		if (!n) continue;
		const next = matcher.replace(content);
		const hash = createHash("sha256").update(next, "utf8").digest("hex");
		const target = path.join(dir, "artifacts", hash.slice(0, 2), `${hash}.gz`);
		if (!fs.existsSync(target)) writeAtomic(target, zlib.gzipSync(Buffer.from(next, "utf8")));
		fs.rmSync(file);
		moved.set(`sha256:${path.basename(file, ".gz")}`, {
			artifact: `sha256:${hash}`,
			bytes: Buffer.byteLength(next, "utf8")
		});
		replacements += n;
		files++;
	}
	const lineFiles = [...listFiles(path.join(dir, "journal")).filter((f) => /\.jsonl(\.gz)?$/.test(f)), ...listFiles(path.join(dir, "transcripts")).filter((f) => /\.jsonl(\.gz)?$/.test(f))];
	for (const file of lineFiles) {
		const gz = file.endsWith(".gz");
		const before = gz ? zlib.gunzipSync(fs.readFileSync(file)).toString("utf8") : fs.readFileSync(file, "utf8");
		let n = 0;
		const after = before.split("\n").map((line) => {
			if (!line.trim()) return line;
			const hasText = matcher.inLine(line);
			const hasMoved = moved.size > 0 && [...moved.keys()].some((h) => line.includes(h));
			if (!hasText && !hasMoved) return line;
			try {
				const counted = { n: 0 };
				const out = JSON.stringify(rewrite(JSON.parse(line), matcher, moved, counted));
				if (!counted.n && !hasMoved) return line;
				n += counted.n;
				return out;
			} catch {
				n += matcher.count(line);
				return matcher.replace(line);
			}
		}).join("\n");
		if (after === before) continue;
		writeAtomic(file, gz ? zlib.gzipSync(Buffer.from(after, "utf8")) : Buffer.from(after, "utf8"));
		replacements += n;
		files++;
	}
	return {
		replacements,
		files,
		artifacts: moved.size
	};
}
/** A parsed line with the text erased from every string in it, and references to moved stored texts updated. */
function rewrite(v, matcher, moved, counted) {
	if (typeof v === "string") {
		const n = matcher.count(v);
		if (!n) return v;
		counted.n += n;
		return matcher.replace(v);
	}
	if (Array.isArray(v)) return v.map((x) => rewrite(x, matcher, moved, counted));
	if (v && typeof v === "object") {
		const out = Object.fromEntries(Object.entries(v).map(([k, x]) => [rewrite(k, matcher, moved, counted), rewrite(x, matcher, moved, counted)]));
		if (isArtifactRef(out)) {
			const to = moved.get(out.artifact);
			if (to) Object.assign(out, to);
		}
		return out;
	}
	return v;
}
function writeAtomic(file, data) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(`${file}.erase.tmp`, data);
	fs.renameSync(`${file}.erase.tmp`, file);
}
function listFiles(dir) {
	if (!fs.existsSync(dir)) return [];
	const out = [];
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) out.push(...listFiles(p));
		else if (e.isFile()) out.push(p);
	}
	return out.sort();
}
// src/main/projects/deleteData.ts
/** How much Kolebra keeps about the project, and the work going on in it that must stop before it can be deleted. */
function projectDataSummary(deps, repoPath) {
	const found = find(deps, repoPath);
	return {
		...counts(deps, found),
		blockers: blockers(deps, found)
	};
}
/**
* Removes the project and deletes everything Kolebra keeps about it. With `stopWork`, work going on in it is stopped
* first; without, or when it does not end in time, throws with nothing changed.
*/
async function deleteProjectData(deps, repoPath, opts = {}) {
	let found = find(deps, repoPath);
	if (opts.stopWork) found = await stopWork(deps, found);
	const { project, inProject } = found;
	const name = project.jiraProjectKey.trim() || path.basename(project.repoPath);
	const stop = blockers(deps, found);
	if (stop.length) throw new Error(`${name} can't be deleted while work is going on in it. ${stop.join(" ")} Stop it, or delete the project with its work stopped.`);
	const deleted = counts(deps, found);
	const problems = [];
	const notes = [];
	const removeFolder = (dir, what) => {
		try {
			fs.rmSync(dir, {
				recursive: true,
				force: true
			});
		} catch (err) {
			problems.push(`${what} could not be removed (${dir}): ${err.message}`);
		}
	};
	deps.recorder.flush();
	const draft = deps.store.get();
	draft.repos = draft.repos.filter((r) => r.id !== project.id);
	draft.sources = draft.sources.filter((s) => !found.sourceIds.includes(s.id));
	draft.logs = {
		...draft.logs,
		sources: draft.logs.sources.filter((s) => !found.logSourceIds.includes(s.id)),
		autoWriteSourceId: draft.logs.autoWriteSourceId && found.sourceIds.includes(draft.logs.autoWriteSourceId) ? null : draft.logs.autoWriteSourceId
	};
	draft.agentAccess = {
		...draft.agentAccess,
		repos: draft.agentAccess.repos.filter((p) => !inProject(p)),
		writeTicketRepos: draft.agentAccess.writeTicketRepos.filter((p) => !inProject(p))
	};
	const saved = deps.store.save(draft, { forget: project.id });
	for (const id of [...found.sourceIds, ...found.logSourceIds]) deps.store.clearSecretsFor(id);
	deps.bus?.emit({
		kind: "settings.updated",
		settings: saved
	});
	const logIssueIds = deps.logs.deleteProject(inProject, found.logSourceIds);
	const rows = deps.db.deleteProjectData(found.tickets.map((t) => t.id), inProject);
	const sandboxes = /* @__PURE__ */ new Map();
	for (const run of rows.runs) {
		if (run.worktreePath) sandboxes.set(run.worktreePath, run.repoPath);
		deps.worktrees.removePrivate(run.id);
		removeFolder(path.join(deps.store.diagnosisSessionsDir, run.id), "A diagnosis session");
	}
	for (const group of rows.groups) if (group.worktreePath) sandboxes.set(group.worktreePath, group.repoPath);
	for (const [worktreePath, repo] of sandboxes) await removeSandbox(deps, repo, worktreePath, project.repoPath, problems);
	removeFolder(deps.worktrees.gatePath(project.repoPath), "The merge gate's checkout");
	const branches = [...rows.runs.map((r) => r.branch), ...rows.groups.map((g) => g.branch)].filter((b) => !!b);
	await cleanRepository(deps, project.repoPath, saved, branches, problems, notes);
	for (const id of rows.conversationIds) removeFolder(path.join(deps.store.requirementsSessionsDir, id), "A conversation's session");
	const space = projectSpace(project.repoPath, project.jiraProjectKey);
	if (!saved.repos.some((r) => projectSpace(r.repoPath, r.jiraProjectKey) === space)) removeFolder(path.join(path.resolve(deps.store.attachmentsDirectory), space), "The project's attachments");
	removeFolder(deps.store.attachmentCacheDir, "The downloaded attachment copies");
	removeFolder(path.join(deps.store.projectsRoot, project.id), "The project's requirements and board");
	const things = {
		ticketIds: found.tickets.map((t) => t.id),
		runIds: rows.runs.map((r) => r.id),
		groupIds: rows.groups.map((g) => g.id),
		conversationIds: rows.conversationIds
	};
	deps.recorder.forget(project.id, things);
	try {
		deps.journal.forget(project.id);
	} catch (err) {
		problems.push(`The project's history could not be removed: ${err.message}`);
	}
	deps.recorder.flush();
	const mention = mentionsOf(deps, found, saved, branches);
	if (mention) try {
		eraseMatchesInHistory(deps.journal.projectDir(null), mention);
	} catch (err) {
		problems.push(`Kolebra's own history could not be cleaned of the project: ${err.message}`);
	}
	deps.journal.record({
		type: "project.deleted",
		actor: "engineer",
		data: {
			by: deps.user?.() ?? userName(),
			deleted,
			...problems.length ? { problems: problems.length } : {}
		}
	});
	deps.bus?.emit({
		kind: "tickets.replaced",
		tickets: deps.db.listTickets()
	});
	deps.bus?.emit({
		kind: "project.dataDeleted",
		repoPath: project.repoPath,
		...things,
		logIssueIds,
		proposalIds: rows.proposalIds
	});
	return {
		settings: saved,
		deleted,
		problems,
		notes
	};
}
var samePath = (a, b) => !!a.trim() && !!b.trim() && path.resolve(a.trim()) === path.resolve(b.trim());
function find(deps, repoPath) {
	const settings = deps.store.get();
	const former = (settings.formerProjects ?? []).find((f) => samePath(f.repoPath, repoPath));
	const project = projectAt$1(settings, repoPath) ?? (former ? { ...former } : null);
	if (!project?.id) throw new Error("That folder is not one of Kolebra's projects.");
	const inProject = (p) => samePath(p, project.repoPath);
	const asListed = former && !projectAt$1(settings, repoPath) ? {
		...settings,
		repos: [...settings.repos, project]
	} : settings;
	const tickets = deps.db.listTickets().filter((t) => {
		const p = ticketRepoPath(t, asListed);
		return p !== null && inProject(p);
	});
	return {
		project,
		settings,
		inProject,
		tickets,
		rows: deps.db.projectRows(tickets.map((t) => t.id), inProject),
		sourceIds: settings.sources.filter((s) => s.repoPath && inProject(s.repoPath)).map((s) => s.id),
		logSourceIds: (settings.logs?.sources ?? []).filter((s) => inProject(s.repoPath)).map((s) => s.id)
	};
}
function counts(deps, found) {
	const requirements = path.join(deps.store.projectsRoot, found.project.id, "requirements");
	let files = 0;
	try {
		files = fs.readdirSync(requirements).filter((f) => /\.(md|markdown)$/i.test(f) && f !== "README.md").length;
	} catch {}
	return {
		tickets: found.tickets.length,
		runs: found.rows.runs.length,
		groups: found.rows.groups.length,
		requirements: files,
		conversations: found.rows.conversationIds.length,
		logIssues: deps.logs.listIssues(null).filter((i) => found.inProject(i.repoPath)).length,
		sources: found.sourceIds.length + found.logSourceIds.length
	};
}
var workOf = (found) => ({
	repoPath: found.project.repoPath,
	inProject: found.inProject,
	runIds: found.rows.runs.map((r) => r.id),
	conversationIds: found.rows.conversationIds
});
function goingOf(found) {
	return {
		runIds: found.rows.runs.filter((r) => r.status === "queued" || r.status === "running" || r.status === "waiting_human").map((r) => r.id),
		groupIds: found.rows.groups.filter((g) => g.status === "running" || g.status === "review").map((g) => g.id),
		chainIds: found.rows.chains.filter((c) => c.status === "running").map((c) => c.id)
	};
}
/** Work going on in the project, each in a sentence saying what it is. A paused or finished run holds nothing open, and goes with the rest. */
function blockers(deps, found) {
	const out = [];
	const going = found.rows.runs.filter((r) => r.status === "queued" || r.status === "running" || r.status === "waiting_human");
	if (going.length) {
		const keys = [...new Set(going.map((r) => deps.db.getTicket(r.ticketId)?.key ?? "an engineer prompt"))];
		out.push(`${going.length === 1 ? "A run is" : `${going.length} runs are`} queued, running or waiting for a review (${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", and more" : ""}).`);
	}
	for (const g of found.rows.groups.filter((g) => g.status === "running" || g.status === "review")) out.push(`The group "${g.name}" is running.`);
	const chains = found.rows.chains.filter((c) => c.status === "running");
	if (chains.length) out.push(`${chains.length === 1 ? "A ticket chain is" : `${chains.length} ticket chains are`} running.`);
	out.push(...deps.busy?.(workOf(found)) ?? []);
	return out;
}
/** Stops the work going on in the project, asking again while some is left, until it has all ended or time runs out. */
async function stopWork(deps, found) {
	if (!deps.stop) return found;
	const until = Date.now() + (deps.stopTimeoutMs ?? 12e4);
	for (;;) {
		if (!blockers(deps, found).length) return found;
		deps.stop(workOf(found), goingOf(found));
		if (Date.now() >= until) return found;
		await new Promise((resolve) => setTimeout(resolve, 250));
		found = find(deps, found.project.repoPath);
	}
}
/**
* Removes a sandbox Kolebra made for a run or a group: git forgets the worktree, and the folder goes. A path that
* holds the repository itself is never removed, whatever the database says.
*/
async function removeSandbox(deps, repoPath, worktreePath, projectPath, problems) {
	const target = path.resolve(worktreePath);
	for (const repo of [repoPath, projectPath]) {
		const kept = path.resolve(repo);
		if (target === kept || kept.startsWith(target + path.sep)) return;
	}
	try {
		await deps.worktrees.removeSides(repoPath, worktreePath);
		await deps.worktrees.remove(repoPath, worktreePath);
	} catch {
		try {
			fs.rmSync(worktreePath, {
				recursive: true,
				force: true
			});
		} catch (err) {
			problems.push(`A sandbox could not be removed (${worktreePath}): ${err.message}`);
		}
	}
	const parent = path.dirname(target);
	if (path.basename(parent) === path.basename(path.resolve(repoPath))) try {
		fs.rmdirSync(parent);
	} catch {}
}
/**
* Takes out of the repository's git folder what Kolebra left there: git's record of the sandboxes, the line ignoring
* Kolebra's working notes (unless another project shares the git folder), and the old Kolebra names of branches.
* Branches are renamed, never deleted: they hold the application's work. Branches already pushed under an old name
* are named in `notes`, for the engineer to rename where they were pushed.
*/
async function cleanRepository(deps, repoPath, saved, recorded, problems, notes) {
	const common = fs.existsSync(repoPath) ? await gitCommonDir(repoPath) : null;
	if (!common) return;
	await deps.worktrees.pruneWorktrees(repoPath);
	let shared = false;
	for (const other of saved.repos) if (other.repoPath.trim() && fs.existsSync(other.repoPath) && await gitCommonDir(other.repoPath) === common) shared = true;
	if (!shared) try {
		await deps.worktrees.unignoreFactoryFiles(repoPath);
	} catch (err) {
		problems.push(`The line ignoring Kolebra's working notes could not be taken out of the repository's .git/info/exclude: ${err.message}`);
	}
	const oldName = (b) => b.startsWith("kolebra/") || recorded.includes(b) && OLD_BRANCH_PREFIXES.some((p) => b.startsWith(p));
	const refs = await git(repoPath, [
		"for-each-ref",
		"--format=%(refname)",
		"refs/heads",
		"refs/remotes"
	], { allowFailure: true });
	const local = [];
	const pushed = [];
	for (const ref of refs.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) if (ref.startsWith("refs/heads/")) {
		const b = ref.slice(11);
		if (oldName(b)) local.push(b);
	} else {
		const [remote, ...rest] = ref.slice(13).split("/");
		const b = rest.join("/");
		if (b && oldName(b)) pushed.push(`${remote}/${b}`);
	}
	const renamed = [];
	for (const from of local) {
		const to = await renameBranch(repoPath, from);
		if (to) renamed.push(`${from} → ${to}`);
		else problems.push(`The branch ${from} could not be renamed: rename it with git branch -m.`);
	}
	if (renamed.length) notes.push(`Renamed ${renamed.length === 1 ? "a branch" : `${renamed.length} branches`} that carried Kolebra's name: ${renamed.join(", ")}.`);
	if (pushed.length) notes.push(`Already pushed under Kolebra's name, so still named that way where they were pushed: ${pushed.join(", ")}. Rename or delete them there.`);
}
/** Renames a branch to its name without Kolebra's prefix (with a number added when that is taken); the new name, or null. */
async function renameBranch(repoPath, from) {
	const base = from.slice(from.indexOf("/") + 1);
	for (let n = 1; n <= 9; n++) {
		const to = n === 1 ? base : `${base}-${n}`;
		if ((await git(repoPath, [
			"branch",
			"-m",
			from,
			to
		], { allowFailure: true })).code !== 0) continue;
		await git(repoPath, [
			"reflog",
			"expire",
			"--expire=now",
			"--expire-unreachable=now",
			`refs/heads/${to}`
		], { allowFailure: true });
		return to;
	}
	return null;
}
/**
* Everything by which Kolebra's own history can name the project: its folder, id, key and ticket keys, the folder's
* name, its branches and sandboxes, and its groups' names. A key, folder name or group name another project still
* has is left out, so that mentions of that project stay. Null when nothing is left to look for.
*/
function mentionsOf(deps, found, saved, branches) {
	const { project } = found;
	const parts = /* @__PURE__ */ new Set();
	const exact = (text, min = 4) => {
		const t = text?.trim();
		if (t && t.length >= min) parts.add(escape(t));
	};
	const word = (text) => parts.add(`(?<![\\w-])${escape(text)}(?![\\w-])`);
	exact(project.repoPath);
	exact(path.resolve(project.repoPath));
	exact(project.id);
	exact(deps.worktrees.gatePath(project.repoPath));
	for (const b of branches) exact(b);
	const key = project.jiraProjectKey.trim();
	if (key && !saved.repos.some((r) => r.jiraProjectKey.trim() === key)) parts.add(`\\b${escape(key)}(?:-\\d+)?\\b`);
	const keyOf = (k) => k.replace(/-\d+$/, "");
	const otherKeys = new Set(saved.repos.map((r) => r.jiraProjectKey.trim()).filter(Boolean));
	for (const t of found.tickets) if (t.key && !otherKeys.has(keyOf(t.key))) parts.add(`\\b${escape(t.key)}\\b`);
	const folder = path.basename(path.resolve(project.repoPath));
	if (folder.length >= 4 && !saved.repos.some((r) => path.basename(path.resolve(r.repoPath)) === folder)) word(folder);
	const otherGroups = new Set(deps.db.listGroups().map((g) => g.name.trim()));
	for (const g of found.rows.groups) {
		const name = g.name.trim();
		if (name.length >= 4 && !otherGroups.has(name)) exact(`"${name}"`);
	}
	if (!parts.size) return null;
	return new RegExp([...parts].sort((a, b) => b.length - a.length).join("|"), "g");
}
var escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function userName() {
	try {
		return os.userInfo().username;
	} catch {
		return "engineer";
	}
}
// src/main/ipc/elicitationHandlers.ts
function assertVendor(vendor) {
	if (!MODEL_VENDORS.some((v) => v.id === vendor)) throw new Error(`Unknown model vendor: ${vendor}`);
}
/**
* The handlers the standalone Elicitator and Kolebra share: settings as read, API keys, adding projects, the
* Requirements page with its surveys, attachments, sharing and bundles, spending, the outside agents server and
* currency. Kolebra adds everything about tickets, runs and logs (./handlers); the Elicitator adds its own few
* (../elicitator/handlers).
*/
function elicitationHandlers(s) {
	const window = () => BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
	const projectData = () => {
		if (!s.projectData) throw new Error("Deleting a project's data is not available.");
		return s.projectData;
	};
	return {
		getSettings: async () => s.store.get(),
		projectCommands: async (repoPath) => projectCommands(s.store.get(), repoPath),
		detectDefaultBranch: (folder) => defaultBranchOfFolder(folder),
		getSecretStatus: async () => s.keys.status(),
		addApiKey: async (vendor, key, label) => {
			assertVendor(vendor);
			const id = s.keys.add(vendor, key, label ?? "");
			return s.keys.verify(vendor, id);
		},
		removeApiKey: async (vendor, keyId) => {
			assertVendor(vendor);
			s.keys.remove(vendor, keyId);
			return s.keys.status();
		},
		renameApiKey: async (vendor, keyId, label) => {
			assertVendor(vendor);
			s.keys.rename(vendor, keyId, label);
			return s.keys.status();
		},
		moveApiKey: async (vendor, keyId, index) => {
			assertVendor(vendor);
			s.keys.move(vendor, keyId, index);
			return s.keys.status();
		},
		checkApiKeys: (vendor, keyId) => {
			if (vendor) assertVendor(vendor);
			return s.keys.verify(vendor ?? void 0, keyId ?? void 0, { clearLimits: Boolean(vendor) });
		},
		pickDirectory: async () => {
			const win = BrowserWindow.getFocusedWindow() ?? void 0;
			const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
			return result.canceled ? null : result.filePaths[0] ?? null;
		},
		createProject: async (input) => {
			const result = await createProject(s.store, input);
			s.bus.emit({
				kind: "settings.updated",
				settings: result.settings
			});
			return result;
		},
		projectDataSummary: async (repoPath) => projectDataSummary(projectData(), repoPath),
		listRequirementsConversations: async (repoPath) => s.requirements.listConversations(repoPath),
		createRequirementsConversation: async (repoPath) => s.requirements.createConversation(repoPath),
		renameRequirementsConversation: async (conversationId, title) => s.requirements.renameConversation(conversationId, title),
		deleteRequirementsConversation: async (conversationId) => s.requirements.deleteConversation(conversationId),
		listRequirementsMessages: async (conversationId) => s.requirements.listMessages(conversationId),
		sendRequirementsMessage: (conversationId, text, attachments) => s.requirements.send(conversationId, text, null, attachments ?? []),
		sendQuestionReplies: (conversationId, replies) => s.requirements.send(conversationId, "", null, [], { questions: replies }),
		listRequirementsQuestions: async (conversationId) => s.requirements.listQuestions(conversationId),
		startRepositorySurvey: async (repoPath, focus) => {
			const { conversation, turn } = s.requirements.startSurvey(repoPath, focus ?? "");
			turn.catch(() => void 0);
			return conversation;
		},
		pickAttachmentFiles: async () => {
			const win = BrowserWindow.getFocusedWindow() ?? void 0;
			const result = await dialog.showOpenDialog(win, {
				title: "Attach files",
				properties: ["openFile", "multiSelections"],
				filters: [{
					name: "Images, PDFs, videos and text",
					extensions: [
						"png",
						"jpg",
						"jpeg",
						"gif",
						"webp",
						"pdf",
						"mp4",
						"mov",
						"m4v",
						"webm",
						"mkv",
						"md",
						"txt",
						"csv",
						"json",
						"html",
						"svg"
					]
				}, {
					name: "All files",
					extensions: ["*"]
				}]
			});
			if (result.canceled) return null;
			return result.filePaths.map((p) => ({
				name: path.basename(p),
				path: p,
				size: fs.statSync(p).size
			}));
		},
		readAttachment: (key) => readAttachmentPreview(s.requirements.attachmentStore, key),
		openAttachment: async (repoPath, uri) => {
			const where = await s.requirements.resolver.openable(repoPath, uri);
			if (!where) throw new Error(`${uri} isn't on this computer, and the project's attachment addresses map it nowhere.`);
			if (/^https?:\/\//.test(where)) await shell.openExternal(where);
			else await shell.openPath(where);
		},
		stopRequirementsTurn: async (conversationId) => s.requirements.stop(conversationId),
		getRequirements: async (repoPath) => s.requirements.snapshot(repoPath),
		exportRequirementsConversation: async (conversationId, opts) => s.requirements.shareConversation(conversationId, opts),
		saveRequirementsConversation: async (conversationId, opts) => {
			const { markdown, fileName } = s.requirements.shareConversation(conversationId, opts);
			const win = window();
			const options = {
				defaultPath: fileName,
				filters: [{
					name: "Markdown",
					extensions: ["md"]
				}]
			};
			const result = await (win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options));
			if (result.canceled || !result.filePath) return null;
			fs.writeFileSync(result.filePath, markdown);
			return result.filePath;
		},
		shareRequirementsConversation: async (conversationId, opts) => {
			if (process.platform !== "darwin") throw new Error("This system has no share menu: copy the conversation or save it as a file instead.");
			const { markdown, fileName } = s.requirements.shareConversation(conversationId, opts);
			const dir = fs.mkdtempSync(path.join(app.getPath("temp"), "kolebra-share-"));
			const file = path.join(dir, fileName);
			fs.writeFileSync(file, markdown);
			const win = window();
			new ShareMenu({ filePaths: [file] }).popup(win ? { window: win } : {});
		},
		canShareNatively: async () => process.platform === "darwin",
		exportRequirementsBundle: async (repoPath) => {
			const win = window();
			const options = {
				title: "Export requirements",
				defaultPath: s.requirements.bundleFileName(repoPath),
				filters: [{
					name: "Requirements bundle",
					extensions: [REQUIREMENTS_BUNDLE_EXTENSION]
				}]
			};
			const result = await (win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options));
			if (result.canceled || !result.filePath) return null;
			return s.requirements.exportBundle(repoPath, result.filePath);
		},
		pickRequirementsBundle: async (repoPath) => {
			const win = window();
			const options = {
				title: "Import requirements",
				properties: ["openFile"],
				filters: [{
					name: "Requirements bundle",
					extensions: [REQUIREMENTS_BUNDLE_EXTENSION]
				}, {
					name: "All files",
					extensions: ["*"]
				}]
			};
			const result = await (win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options));
			if (result.canceled || !result.filePaths[0]) return null;
			return s.requirements.previewBundle(repoPath, result.filePaths[0]);
		},
		importRequirementsBundle: (repoPath, file, opts) => s.requirements.importBundle(repoPath, file, { replaceChanged: opts?.replaceChanged === true }),
		getProjectSpend: async (repoPath) => projectSpend(s.db, repoPath),
		getAgentAccessStatus: async () => s.agentAccess.status(),
		regenerateAgentAccessToken: () => s.agentAccess.regenerateToken(),
		getExchangeRates: async () => s.exchangeRates.get(),
		refreshExchangeRates: () => s.exchangeRates.refresh(),
		openPath: async (p) => {
			if (/^https?:\/\//.test(p)) await shell.openExternal(p);
			else await shell.openPath(p);
		},
		revealPath: async (p) => shell.showItemInFolder(p)
	};
}
/** Registers each handler on its channel. An error reaches the window as a plain message. */
function registerHandlers(impl) {
	for (const [name, fn] of Object.entries(impl)) ipcMain.handle(channelFor(name), async (_event, ...args) => {
		try {
			return await fn(...args);
		} catch (err) {
			throw new Error(err.message ?? String(err));
		}
	});
}
// src/main/elicitator/handlers.ts
/**
* The standalone Elicitator's handlers: those it shares with Kolebra, saving settings and deleting a project's data
* its own way (it has no ticket sources, runs or logs to see to), and empty answers for the lists the window loads
* as it starts. Every other method of the window's API has no handler here: nothing in this app's window calls one.
*/
function registerElicitatorHandlers(s) {
	registerHandlers({
		...elicitationHandlers(s),
		saveSettings: async (settings) => {
			assertFoldersBesideApplications(settings, s.store.dataDirectory);
			const prior = s.store.get();
			const branches = await settleDefaultBranches(prior.repos, settings.repos);
			const commands = settleCommandFields(prior.repos, branches.repos);
			for (const note of [...branches.notes, ...commands.notes]) s.bus.toast("info", note);
			const saved = s.store.save({
				...settings,
				repos: commands.repos,
				sources: prior.sources,
				logs: prior.logs
			});
			s.bus.emit({
				kind: "settings.updated",
				settings: saved
			});
			return saved;
		},
		deleteProjectData: (repoPath, opts) => deleteProjectData(s.projectData, repoPath, { stopWork: opts?.stopWork === true }),
		listTickets: async () => [],
		listRuns: async () => [],
		listPendingGates: async () => [],
		listLanes: async () => [],
		jiraStatuses: async () => ({}),
		listLogIssues: async () => [],
		logSourceStatuses: async () => [],
		listAgentProposals: async () => [],
		listGroups: async () => []
	});
}
// src/main/elicitator/index.ts
/**
* The standalone Elicitator: the Requirements page with its agent, repository surveys, attachments and the server
* outside agents connect to, as an app of its own. It keeps its own data folder, settings, keys and database, so it
* runs beside Kolebra on the same computer or without it. It creates no tickets and runs no workflows: what it
* gathers is exported as a bundle, which Kolebra imports.
*/
var here = path.dirname(fileURLToPath(import.meta.url));
var APP_NAME = "Kolebra Elicitator";
/** The name of the app's data folder, inside the system's folder for application data. */
var DATA_FOLDER = "kolebra-elicitator";
/** The outside agents server's port on a first start: one above Kolebra's, so both can be on at once. */
var DEFAULT_PORT = 7864;
app.setName(APP_NAME);
if (!app.commandLine.hasSwitch("user-data-dir")) app.setPath("userData", path.join(app.getPath("appData"), DATA_FOLDER));
var db = null;
var requirements = null;
var agentAccess = null;
var exchangeRates = null;
var recorder = null;
var quitting = false;
function createWindow() {
	return createAppWindow({
		title: APP_NAME,
		here,
		quitting: () => quitting,
		page: "elicitator.html"
	});
}
async function bootstrap() {
	if (app.isPackaged) await adoptShellPath().catch(() => false);
	const userData = app.getPath("userData");
	const firstStart = !fs.existsSync(path.join(userData, "settings.json"));
	const bus = new EventBus();
	const store = new CoreSettingsStore();
	if (firstStart) store.update((s) => {
		s.agentAccess.port = DEFAULT_PORT;
	});
	const history = new HistoryJournal({
		root: store.historyRoot,
		settings: () => store.get(),
		secrets: () => [...store.secretValues(), ...store.historyErasures()],
		onError: (e) => console.warn("Writing the project history failed:", e)
	});
	let projectsBefore = store.get();
	history.syncProjects(null, projectsBefore);
	store.onChange((next) => {
		history.syncProjects(projectsBefore, next);
		projectsBefore = next;
	});
	refreshGitRemotes(store).catch((e) => console.warn("Reading the projects' git remotes failed:", e));
	const keyRing = new ApiKeyRing(store, (secrets) => bus.emit({
		kind: "secrets.updated",
		secrets
	}));
	const database = new Database(path.join(userData, "elicitator.sqlite"));
	db = database;
	const worktrees = new WorktreeManager(() => store.worktreeRoot);
	const attachments = new AttachmentResolver(new LocalAttachmentStore(() => store.attachmentsDirectory), () => store.attachmentCacheDir, (repoPath) => projectAt$1(store.get(), repoPath)?.attachmentMappings);
	const rec = new HistoryRecorder({
		journal: history,
		db: database,
		settings: () => store.get(),
		projectsRoot: () => store.projectsRoot
	});
	recorder = rec;
	rec.attach(bus);
	database.onDelete = (d) => rec.deleted(d);
	for (const r of store.get().repos) if (r.repoPath.trim()) rec.requirementFiles(r.repoPath);
	const transcripts = new TranscriptStore({
		journal: history,
		settings: () => store.get(),
		secrets: () => [...store.secretValues(), ...store.historyErasures()],
		onError: (e) => console.warn("Writing an agent transcript failed:", e)
	});
	const service = new ElicitationService({
		db: database,
		bus,
		store,
		keys: keyRing.source("anthropic"),
		resolver: attachments,
		transcripts,
		worktrees,
		product: {
			app: APP_NAME,
			version: app.getVersion()
		}
	});
	requirements = service;
	agentAccess = new AgentAccessServer({
		store,
		bus,
		requirements: service,
		createProject: (input) => createProject(store, input),
		version: app.getVersion()
	});
	exchangeRates = new ExchangeRateService({
		bus,
		store,
		file: path.join(userData, "exchange-rates.json")
	});
	registerElicitatorHandlers({
		db: database,
		bus,
		store,
		keys: keyRing,
		requirements: service,
		agentAccess,
		exchangeRates,
		projectData: {
			store,
			db: database,
			logs: {
				listIssues: () => [],
				deleteProject: () => []
			},
			journal: history,
			recorder: rec,
			worktrees,
			bus,
			busy: (work) => work.conversationIds.some((id) => service.getConversation(id)?.busy) ? ["The agent is answering in one of its conversations."] : [],
			stop: (work) => {
				for (const id of work.conversationIds) try {
					service.stop(id);
				} catch {}
			}
		}
	});
	createWindow();
	agentAccess.start();
	exchangeRates.start();
	keyRing.verify();
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
	app.on("second-instance", () => {
		const win = BrowserWindow.getAllWindows()[0];
		if (!win) return;
		if (win.isMinimized()) win.restore();
		win.show();
		win.focus();
	});
	app.whenReady().then(() => {
		bootstrap().catch((err) => {
			console.error(`${APP_NAME} failed to start:`, err);
			dialog.showErrorBox(`${APP_NAME} failed to start`, err.message ?? String(err));
		});
		app.on("activate", () => {
			if (BrowserWindow.getAllWindows().length === 0 && db) createWindow();
		});
	});
	app.on("window-all-closed", () => {
		if (process.platform !== "darwin") app.quit();
	});
	/** Quits in order: the server and any reply under way are stopped, what is left is recorded, and then the database is closed. */
	app.on("before-quit", (event) => {
		if (quitting) return;
		quitting = true;
		if (!db) return;
		event.preventDefault();
		(async () => {
			try {
				await agentAccess?.stop();
				exchangeRates?.stop();
				requirements?.stopAll();
				recorder?.flush();
			} catch (err) {
				console.error(`${APP_NAME}: stopping failed:`, err);
			} finally {
				db?.close();
				db = null;
				app.quit();
			}
		})();
	});
}
export { APP_NAME, DATA_FOLDER, DEFAULT_PORT };
