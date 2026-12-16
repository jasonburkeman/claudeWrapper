// Session manager (design §2): project registry, per-project policy and spend, sessions,
// turn log, and the control plane (pin, force stop, switch, handoff sub-session, floor override).

import { Trace, type TraceStep } from "./trace.js";
import { requestCost, turnCeiling, TurnSpendGuard, type RequestUsage } from "./turncap.js";
import { isAuthError, loginCommand } from "./auth.js";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { compactWindow, DEFAULT_TRIM_AT, haikuSummarizer, MIN_COMPACT_WINDOW, withSummary, type Summarizer } from "./trim.js";
import { costReport, type CostReport } from "./costs.js";
import { currentAlerts, newAlerts, type Alert, type CapUse } from "./alerts.js";
import { addOutcome, describeOutcomes, outcomeShift, type Outcomes } from "./outcomes.js";
import { addEvent, applyLearning, bias, describeLearning, learnedConfig, type LearnEvent, type Learned } from "./learn.js";
import { haikuClassifier, smartClassify, type SideClassifier } from "./smart.js";
import { TestWatch } from "./agent/turnwatch.js";
import { handoffBrief, loopCheckpoint, planStart, ratedTier } from "./agent/auto.js";
import { runAgent } from "./agent/loop.js";
import type { AgentMessage, ChatModel } from "./agent/model.js";
import { estimateTaskUSD, type MoneyGuard } from "./agent/money.js";
import { MODEL_RATINGS } from "./agent/ratings.js";
import { applyToProject, closeScratch, createScratch, scratchStat, type Scratch } from "./agent/scratch.js";
import { ToolBox, insideRoot } from "./agent/tools.js";
import { classify, type Classification } from "./classify.js";
import { applyWindow, parseRateLimitEvent, planStatus, turnPlan, type PlanUsage, type PlanWindow, type TurnPlan } from "./planusage.js";
import type { TaskType } from "./classify.js";
import { shortWhy, type SwitchMark } from "./switchwhy.js";
import { externalSystemPrompt, historyCut, type ExternalModel, type ExternalProvider, type ExternalResult } from "./providers.js";
import { MODELS, type Effort, type Tier } from "./models.js";
import { coldLoadCost, DEFAULT_CONFIG, handoffCost, route, type Decision, type HandoffMode, type RouterConfig, type SessionState } from "./router.js";
import { defaultQuery, seedMessage, WrappedSession, type QueryFn, type TurnTokens } from "./session.js";
import { pathKey } from "./discover.js";
import { insideWorkspace, workBranch } from "./hosted.js";
import type { SyncSnapshot } from "./sync.js";
import { messagesAfter, transcriptToChat, type ReadTranscript } from "./transcript.js";
import { searchSessions, type SearchHit } from "./search.js";
import { exportFileName, toJson, toMarkdown } from "./export.js";
import { AttachmentStore, claudeParts, LIMITS as ATTACH_LIMITS, withTextFiles, type AttachmentMeta } from "./attachments.js";
import { capAction, capRemaining, capStatus, NO_CAPS, sanitizeCaps, serverDay, type CapStatus, type SpendCaps } from "./caps.js";

export interface Policy {
  /** Down-switch margin (design §5.1). */
  margin: number;
  minTurnsBetweenSwitches: number;
  /** Highest tier the router may pick on its own (a security/schema floor can still exceed it). */
  maxTier: Tier;
  /** Monthly budget in USD; 0 = none. New messages stop at 100%, and a running turn stops when it would pass it. */
  budgetUSD: number;
  /** Most a single message (one Claude turn) may spend, USD; 0 = no cap. The turn is stopped when it passes this. */
  turnCapUSD: number;
  /** Ask Haiku how hard a message is when the free rules aren't sure (fractions of a cent per check). */
  smartAuto: boolean;
  /** Context trimming (src/trim.ts): summarize older turns so each turn sends fewer tokens. */
  trimContext: boolean;
  /** Claude: compact once the conversation nears this many tokens (at least 100K). */
  trimAtTokens: number;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  policy: Policy;
  /** Keep chat transcripts on disk (opt-in; design §10). Always on in hosted mode. */
  logTranscripts: boolean;
  createdAt: string;
  /** GitHub repo (owner/name) this folder was cloned from. Hosted mode clones it again after a restart. */
  repo?: string | null;
  /** GitLab project this folder was cloned from (its web address). GitHub ones use repo. */
  remote?: { provider: "gitlab"; url: string } | null;
  /** What Auto has learned from your manual switches and pushback in this project. */
  learned?: Learned;
  /** Which Claude model passed or failed which kind of task here (src/outcomes.ts). */
  outcomes?: Outcomes;
  /** Set when the folder is a copy made by "Import from claude.ai" (src/claudeai.ts). Nothing syncs back. */
  origin?: { kind: "claude.ai"; importedAt: string; uuid: string | null; name: string };
}

/** Hosted mode (src/hosted.ts): what the manager does differently in a Cloudflare container. */
export interface HostedOptions {
  /** Projects must live inside this folder. */
  workspace: string;
  /** Hard cap on spend per calendar month, all projects together, USD. */
  monthlyBudgetUSD: number;
  /** Called after each save (uploads the state). */
  onFlush?: () => void;
  /** Clone a project's repo again when its folder is gone (container disk wiped). */
  reclone?: (project: Project, sessionId: string) => Promise<void>;
  /** Commit and push Claude's changes after a turn. Returns a note for the chat, or null. */
  afterTurn?: (dir: string, sessionId: string, turn: number) => Promise<{ ok: boolean; note: string } | null>;
  /** Text that rebuilds context from the saved chat after a restart. */
  recap?: (messages: ChatMessage[]) => string;
  /** Why the container last started, in plain words (from the Worker), for the re-clone note. */
  restartReason?: string | null;
}

export interface TurnRecord {
  at: string;
  tier: Tier;
  effort: Effort;
  reason: string;
  switched: boolean;
  direction: Decision["direction"];
  handoff: HandoffMode | null;
  tokens: TurnTokens;
  costUSD: number;
  /** cacheRead / all input tokens for the turn, 0–1. */
  cacheHit: number;
  ok: boolean;
  /** What kind of work the router thought this was. */
  taskType?: TaskType;
  /** true when Auto picked the model (not pinned). */
  auto?: boolean;
  /** Who judged the message: the free rules or the Haiku check. */
  classifiedBy?: "rules" | "haiku";
  /** USD of the Haiku check, included in costUSD. */
  classifierCostUSD?: number;
  /** A non-Claude model answered this turn (OpenRouter id). `tier` is then just the session's Claude tier. */
  externalModel?: string;
  /** The last test run in this turn failed. */
  testsFailed?: boolean;
  /** Outcome learning: recorded once your next message (or a switch) shows how this turn went. */
  outcome?: "pass" | "fail";
  /** Other models: what the provider's prompt cache saved on this turn, USD, when it said. */
  cacheSavedUSD?: number;
  /** Every stage that touched this turn's model pick, in order (src/trace.ts). */
  trace?: TraceStep[];
  /** Claude plan usage when the turn ended: the tightest window (plan sign-in only). */
  plan?: TurnPlan;
  /** A few words on why this turn's model changed (src/switchwhy.ts); set only when it did. */
  why?: string;
}

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  text: string;
  at: string;
  /** User messages: files and images sent with it (src/attachments.ts). */
  attachments?: AttachmentMeta[];
  tier?: Tier;
  /** Assistant replies: effort and cost of the turn, filled in when it finishes. */
  effort?: Effort;
  costUSD?: number;
  /** Assistant replies: what Claude did along the way ("Read README.md", "Ran npm test"), in order. */
  steps?: string[];
  /** Assistant replies from a non-Claude model: its display name. */
  model?: string;
  /** A question for the user with buttons (agent mode): spend, a command, applying changes. */
  ask?: AskCard;
  /** System notes for a model switch: from/to and a short why, so the UI can draw a compact marker. */
  switch?: SwitchMark;
}

export interface AskCard {
  id: string;
  kind: "spend" | "command" | "apply";
  options: { id: string; label: string }[];
  /** Option id the user picked, or "expired" when the app restarted or the turn was stopped. */
  answer?: string;
}

export type SessionStatus = "idle" | "running" | "stopped";

export interface SessionRecord {
  id: string;
  projectId: string;
  parentId: string | null;
  title: string;
  createdAt: string;
  status: SessionStatus;
  router: SessionState;
  costUSD: number;
  turns: TurnRecord[];
  messages: ChatMessage[];
  lastReason: string;
  floorOverrideAt: string | null;
  /** Pinned to the top of the Sessions list (not the model pin, which is router.pinned). */
  starred?: boolean;
  /** One column of a side-by-side model comparison (hidden from the Sessions list; its cost still counts). */
  compare?: { group: string; label: string; model: string; seconds?: number; error?: string | null };
  /** Agent SDK session id of the live conversation, so it can be resumed after a restart. */
  claudeSessionId: string | null;
  /** Claude Code session this was continued from. Forked (a copy) unless `linked`. */
  importedFrom: string | null;
  /**
   * PC only: this continues the Claude Code session itself (same conversation, not a copy), so
   * turns sent here show up in `claude --resume` and turns added there are pulled in here.
   */
  linked?: boolean;
  /** linked: the last transcript message already shown here. */
  transcriptUuid?: string | null;
  /** Effort chosen by the user for every turn of this session; null = the router decides. */
  effortPin?: Effort | null;
  /** While a turn runs: what Claude is doing now, for the "thinking…" indicator. Not saved. */
  progress?: { phase: string; detail: string; since: string } | null;
  /** messages[0..seenUpTo) have been seen by the user. Anything after a finished turn is "waiting". */
  seenUpTo?: number;
  /** Chat with a non-Claude model (plain chat, no tools). null/absent = Claude. */
  external?: { model: string; label: string; agent?: boolean } | null;
  /** Other models: summary of the older chat turns that no longer fit (the first `upTo` of them). */
  externalSummary?: { upTo: number; text: string } | null;
  /** messages[from..] were exchanged with other models; Claude's next turn is told about them. */
  claudeMissedFrom?: number | null;
}

/** What a session needs from the user (an unread reply or a stop notice). */
export type Attention = { kind: "reply" | "stopped"; at: string; preview: string } | null;


export interface UiState {
  /** Project chosen in the picker last time, restored on the next start. */
  lastProjectId: string | null;
  /** Folders whose subfolders are all offered as projects (e.g. C:\\Users\\me\\Documents\\projects). */
  projectRoots: string[];
  /** Unified chat: the session each project's messages go to (projectId -> sessionId). */
  chatSessions: Record<string, string>;
  /** Settings › Model & effort › Default for new chats: applied to every new top-level session in any project. */
  defaults: ModelDefaults;
  /** Settings › Model & effort › Spend caps: daily and per-chat limits on every model (src/caps.ts). */
  caps: SpendCaps;
}

/** Global default model and effort for new chats. All null = Auto for both. */
export interface ModelDefaults {
  tier: Tier | null;
  effort: Effort | null;
  /** A non-Claude model (OpenRouter) instead of Claude. */
  external: { model: string; label: string; supportsTools: boolean } | null;
}
const NO_DEFAULTS: ModelDefaults = { tier: null, effort: null, external: null };

interface Persisted {
  version: 1;
  projects: Project[];
  sessions: SessionRecord[];
  ui?: UiState;
  /** Hosted: the session list last sent by `cw sync` on the PC (titles, folders, times only). */
  synced?: SyncSnapshot | null;
  /** Spend alerts already sent (src/alerts.ts keys), so each fires once. */
  alertsFired?: string[];
}

export const DEFAULT_POLICY: Policy = { margin: 0.5, minTurnsBetweenSwitches: 3, maxTier: 3, budgetUSD: 0, turnCapUSD: 0, smartAuto: true, trimContext: true, trimAtTokens: DEFAULT_TRIM_AT };

const PUSHBACK = /\b(that'?s wrong|still (failing|broken|wrong)|doesn'?t work|not working|same error|try again)\b/i;

export class SessionManager extends EventEmitter {
  private projects = new Map<string, Project>();
  private sessions = new Map<string, SessionRecord>();
  private live = new Map<string, WrappedSession>();
  private saveTimer: NodeJS.Timeout | null = null;
  private ui: UiState = { lastProjectId: null, projectRoots: [], chatSessions: {}, defaults: { ...NO_DEFAULTS }, caps: { ...NO_CAPS } };
  /** Sessions whose running turn is on Haiku because a spend cap was hit in cheaper mode: checkpoints may not move them up. */
  private cheaperTurn = new Set<string>();
  private syncedSnapshot: SyncSnapshot | null = null;
  /** Hosted: sessions whose Claude Code conversation was lost in a restart; the next turn starts from a recap. */
  private needsRecap = new Set<string>();
  /** Plan usage windows heard from Claude Code (docs/budget-routing.md, Phase 1). In memory only; read-only, no routing effect. */
  private plan: PlanUsage = { windows: {} };

  constructor(
    private readonly queryFn: QueryFn | undefined,
    private readonly storePath: string | null,
    private readonly opts: { validatePaths?: boolean; hosted?: HostedOptions; readTranscript?: ReadTranscript; sideClassifier?: SideClassifier | null; summarizer?: Summarizer | null; external?: ExternalProvider | null; claudePaid?: () => boolean;
      /** Agent mode for non-Claude models (PC only): their own tools in a scratch checkout, with the money guard. */
      agent?: { guard: MoneyGuard; model: (id: string) => Promise<ChatModel | null> } | null;
      /** Where attached files are kept; default: next to the state file (a temp folder without one). */
      attachments?: AttachmentStore } = {},
  ) {
    super();
    // The Haiku check runs on the real Agent SDK only; demo and tests use the rules unless they pass one.
    this.side = opts.sideClassifier !== undefined ? opts.sideClassifier : queryFn ? null : haikuClassifier(defaultQuery);
    this.summarizer = opts.summarizer !== undefined ? opts.summarizer : queryFn ? null : haikuSummarizer(defaultQuery);
    this.files = opts.attachments ?? new AttachmentStore(storePath ? join(dirname(storePath), "attachments") : null);
    this.load();
  }

  private readonly side: SideClassifier | null;
  /** Attached files (src/attachments.ts). */
  readonly files: AttachmentStore;
  private readonly summarizer: Summarizer | null;
  private alertsFired: string[] = [];
  private externalAbort = new Map<string, AbortController>();
  /** Agent mode: open scratch checkouts and conversation per session (not saved; a restart starts fresh). */
  private scratches = new Map<string, Scratch>();
  private agentHistory = new Map<string, AgentMessage[]>();
  /** Questions waiting for a button press: ask id → resolver. */
  private asks = new Map<string, { sessionId: string; resolve: (answer: string) => void }>();

  // ---------- persistence ----------

  private load(): void {
    if (!this.storePath || !existsSync(this.storePath)) return;
    const data = JSON.parse(readFileSync(this.storePath, "utf8")) as Persisted;
    for (const p of data.projects) {
      p.policy = sanitizePolicy({ ...DEFAULT_POLICY, ...p.policy }); // fills settings added since it was saved
      this.projects.set(p.id, p);
    }
    this.syncedSnapshot = data.synced && Array.isArray(data.synced.sessions) ? data.synced : null;
    this.alertsFired = Array.isArray(data.alertsFired) ? data.alertsFired.filter((k) => typeof k === "string") : [];
    if (data.ui) this.ui = {
      lastProjectId: data.ui.lastProjectId ?? null,
      projectRoots: Array.isArray(data.ui.projectRoots) ? data.ui.projectRoots.filter((x) => typeof x === "string") : [],
      chatSessions: data.ui.chatSessions && typeof data.ui.chatSessions === "object" ? { ...data.ui.chatSessions } : {},
      defaults: data.ui.defaults && typeof data.ui.defaults === "object" ? { ...NO_DEFAULTS, ...data.ui.defaults } : { ...NO_DEFAULTS },
      caps: sanitizeCaps(data.ui.caps),
    };
    for (const s of data.sessions) {
      // Sessions saved before read tracking existed: count their history as already seen.
      s.seenUpTo = Math.min(typeof s.seenUpTo === "number" ? s.seenUpTo : s.messages.length, s.messages.length);
      if (s.status === "running") {
        // A restart (deploy, crash, container sleep) ends running turns. Say so in the chat, or the
        // last thing it shows is "Copying the repo…" / "thinking" with nothing after it.
        s.status = "stopped";
        s.messages.push({ role: "system", text: "The dashboard restarted while Claude was working on this, so that message was cut off. Send it again to continue.", at: new Date().toISOString() });
      }
      // Question cards can't be answered after a restart: their turn (and scratch copy) is gone.
      for (const m of s.messages) if (m.ask && !m.ask.answer) m.ask.answer = "expired";
      s.router.turnsSinceSwitch ??= Infinity;
      s.claudeSessionId ??= null;
      s.importedFrom ??= null;
      s.progress = null;
      if (this.opts.hosted && s.claudeSessionId && s.messages.length) {
        // Claude Code's own conversation file lived on the wiped disk; continue from the saved chat instead.
        s.claudeSessionId = null;
        this.needsRecap.add(s.id);
      }
      this.sessions.set(s.id, s);
    }
  }

  private save(): void {
    if (!this.storePath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 200);
  }

  /** Write state now (also called on shutdown so the last change isn't lost). */
  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.storePath) return;
    const data: Persisted = {
      version: 1,
      ui: this.ui,
      synced: this.syncedSnapshot,
      alertsFired: this.alertsFired,
      projects: [...this.projects.values()],
      sessions: [...this.sessions.values()].map((s) => {
        const p = this.projects.get(s.projectId);
        return p?.logTranscripts || this.opts.hosted ? s : { ...s, messages: [] };
      }),
    };
    mkdirSync(dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, (_k, v) => (v === Infinity ? null : v), 2));
    renameSync(tmp, this.storePath);
    this.opts.hosted?.onFlush?.();
  }

  private changed(sessionId?: string): void {
    this.emit("update", { sessionId: sessionId ?? null });
    this.save();
  }

  // ---------- UI state ----------

  uiState(): UiState {
    return { ...this.ui, projectRoots: [...this.ui.projectRoots], chatSessions: { ...this.ui.chatSessions }, defaults: { ...this.ui.defaults }, caps: { ...this.ui.caps } };
  }

  /** Daily and per-chat spend caps (src/caps.ts). Fields left out keep their current value. */
  setCaps(patch: unknown): UiState {
    this.ui.caps = sanitizeCaps(patch, this.ui.caps);
    this.save();
    return this.uiState();
  }

  /** USD spent today (the server's local day), all chats and models. */
  daySpend(now = Date.now()): number {
    const today = serverDay(now);
    let total = 0;
    for (const s of this.sessions.values()) for (const t of s.turns) if (serverDay(t.at) === today) total += t.costUSD;
    return total;
  }

  /** The spend-cap meters, for one chat (daily and per-chat) or overall (daily only). */
  capStatus(sessionId?: string): CapStatus {
    const s = sessionId ? this.session(sessionId) : null;
    return capStatus(this.ui.caps, this.daySpend(), s ? s.turns.reduce((a, t) => a + t.costUSD, 0) : null);
  }

  private capCheck(s: SessionRecord) {
    const r = s.router;
    return capAction(this.capStatus(s.id), { external: Boolean(s.external), pinned: r.pinned, floor: r.floorOverride ? null : r.floor });
  }

  /** Default model and effort for new chats in every project. external: an OpenRouter model id, or null for Claude. */
  async setDefaults(d: { tier: Tier | null; effort: Effort | null; external: string | null }): Promise<UiState> {
    let external: ModelDefaults["external"] = null;
    if (d.external) {
      const x = this.opts.external;
      if (!x?.configured()) throw new HttpError(400, "Other models need an OpenRouter key. See Help › Other models.");
      const m = (await x.models()).find((y) => y.id === d.external);
      if (!m) throw new HttpError(404, `model ${d.external} isn't offered`);
      external = { model: m.id, label: m.name, supportsTools: Boolean(m.supportsTools) };
    }
    this.ui.defaults = { tier: external ? null : d.tier, effort: external ? null : d.effort, external };
    this.save();
    return this.uiState();
  }

  /** Replace the list of projects folders. In live mode each must exist. */
  setProjectRoots(roots: string[]): UiState {
    const clean: string[] = [];
    for (const r of roots.map((x) => x.trim().replace(/[\\/]+$/, "")).filter(Boolean)) {
      this.checkFolder(r);
      if (!clean.some((c) => c.toLowerCase() === r.toLowerCase())) clean.push(r);
    }
    if (clean.length > 20) throw new HttpError(400, "at most 20 projects folders");
    this.ui.projectRoots = clean;
    this.save();
    return this.uiState();
  }

  setLastProject(projectId: string | null): UiState {
    if (projectId !== null) this.project(projectId);
    this.ui.lastProjectId = projectId;
    this.save();
    return this.uiState();
  }

  // ---------- unified chat ----------

  /**
   * The session the unified chat sends a project's messages to: the one chosen last
   * (setChatSession), else the project's most recently active top-level session, else a new one.
   * fresh: start a new session for this project ("New chat").
   */
  chatSession(projectId: string, opts: { fresh?: boolean } = {}): SessionRecord {
    this.project(projectId);
    const chosen = this.ui.chatSessions[projectId];
    if (!opts.fresh) {
      if (chosen && this.sessions.get(chosen)?.projectId === projectId) return this.sessions.get(chosen)!;
      const latest = this.listSessions(projectId).filter((s) => !s.parentId)
        .sort((a, b) => lastActivity(b).localeCompare(lastActivity(a)))[0];
      if (latest) { this.ui.chatSessions[projectId] = latest.id; this.save(); return latest; }
    }
    const s = this.createSession(projectId);
    this.ui.chatSessions[projectId] = s.id;
    this.save();
    return s;
  }

  /** Point the unified chat at this session for its project (e.g. after opening it from the Sessions list). */
  setChatSession(sessionId: string): UiState {
    const s = this.session(sessionId);
    this.ui.chatSessions[s.projectId] = s.id;
    this.save();
    return this.uiState();
  }

  /** Unified chat history: every project's chat session, merged in time order (newest last). */
  feed(limit = 300): { projectId: string; sessionId: string; role: ChatMessage["role"]; text: string; at: string; tier?: Tier; effort?: Effort; costUSD?: number; steps?: string[]; model?: string; switch?: SwitchMark }[] {
    const out: ReturnType<SessionManager["feed"]> = [];
    for (const [projectId, sessionId] of Object.entries(this.ui.chatSessions)) {
      const s = this.sessions.get(sessionId);
      if (!s || s.projectId !== projectId) continue;
      for (const m of s.messages) out.push({ projectId, sessionId, ...m });
    }
    // Stable sort keeps each session's own order for equal timestamps.
    return out.map((m, i) => ({ m, i })).sort((a, b) => a.m.at.localeCompare(b.m.at) || a.i - b.i).map((x) => x.m).slice(-limit);
  }

  // ---------- projects ----------

  listProjects(): Project[] {
    return [...this.projects.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  createProject(name: string, path: string, policy: Partial<Policy> = {}, logTranscripts = false): Project {
    if (!name.trim()) throw new HttpError(400, "project name is required");
    this.checkFolder(path);
    const p: Project = { id: randomUUID(), name: name.trim(), path: path.trim(), policy: { ...DEFAULT_POLICY, ...policy }, logTranscripts, createdAt: new Date().toISOString() };
    this.projects.set(p.id, p);
    this.changed();
    return p;
  }

  updateProject(id: string, patch: { name?: string; path?: string; policy?: Partial<Policy>; logTranscripts?: boolean }): Project {
    const p = this.project(id);
    if (patch.name !== undefined) p.name = patch.name.trim() || p.name;
    if (patch.path !== undefined) {
      this.checkFolder(patch.path);
      p.path = patch.path.trim();
    }
    if (patch.logTranscripts !== undefined) p.logTranscripts = patch.logTranscripts;
    if (patch.policy) p.policy = sanitizePolicy({ ...p.policy, ...patch.policy });
    this.changed();
    return p;
  }

  /** Add a folder found on this machine as a project, or return the existing one for it. */
  importProject(path: string, name?: string): { project: Project; created: boolean } {
    const existing = this.findProjectByPath(path);
    if (existing) return { project: existing, created: false };
    const fallback = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
    return { project: this.createProject(name?.trim() || fallback, path), created: true };
  }

  /**
   * Take a project off the dashboard, with its sessions. Local mode never touches the folder.
   * Hosted mode also deletes its clone, which lives only in the dashboard's workspace (work is
   * already pushed to cw/... branches after every turn).
   */
  removeProject(id: string): { removed: string; folderDeleted: boolean } {
    const p = this.project(id);
    const sessions = [...this.sessions.values()].filter((s) => s.projectId === id);
    if (sessions.some((s) => s.status === "running")) throw new HttpError(409, "a session in this project is running; stop it first");
    for (const s of sessions) { void this.live.get(s.id)?.close(); this.live.delete(s.id); this.needsRecap.delete(s.id); this.sessions.delete(s.id); }
    this.projects.delete(id);
    if (this.ui.lastProjectId === id) this.ui.lastProjectId = null;
    delete this.ui.chatSessions[id];
    let folderDeleted = false;
    const h = this.opts.hosted;
    if (h && p.path && insideWorkspace(h.workspace, p.path) && resolve(p.path) !== resolve(h.workspace)) {
      try { rmSync(p.path, { recursive: true, force: true }); folderDeleted = true; } catch { /* already gone */ }
    }
    this.changed();
    return { removed: p.name, folderDeleted };
  }

  /** Mark a project as a local copy of a claude.ai project. */
  setProjectOrigin(id: string, origin: NonNullable<Project["origin"]>): Project {
    const p = this.project(id);
    p.origin = origin;
    this.changed();
    return p;
  }

  /** Remember which GitHub repo a project folder came from (hosted mode clones it again after a restart). */
  setProjectRepo(id: string, fullName: string | null): Project {
    const p = this.project(id);
    p.repo = fullName;
    this.changed();
    return p;
  }

  /** Remember which GitLab project a folder came from, so the picker stops offering it. */
  setProjectRemote(id: string, remote: NonNullable<Project["remote"]> | null): Project {
    const p = this.project(id);
    p.remote = remote;
    this.changed();
    return p;
  }

  findProjectByPath(path: string): Project | undefined {
    const key = pathKey(path);
    return [...this.projects.values()].find((p) => p.path && pathKey(p.path) === key);
  }

  private checkFolder(path: string): void {
    const h = this.opts.hosted;
    if (h && !insideWorkspace(h.workspace, path)) throw new HttpError(400, `On the hosted dashboard projects live in ${h.workspace}. Clone a repo from the Settings tab to add one.`);
    if (!this.opts.validatePaths) return;
    const p = path.trim();
    if (!p) throw new HttpError(400, "a working folder is required in live mode (sessions run there)");
    let ok = false;
    try { ok = statSync(p).isDirectory(); } catch { ok = false; }
    if (!ok) throw new HttpError(400, `folder not found: ${p}`);
  }

  project(id: string): Project {
    const p = this.projects.get(id);
    if (!p) throw new HttpError(404, "project not found");
    return p;
  }

  // ---------- sessions ----------

  listSessions(projectId?: string): SessionRecord[] {
    return [...this.sessions.values()]
      .filter((s) => !projectId || s.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Pin a session to the top of the Sessions list, or unpin it. */
  setStarred(id: string, on: boolean): SessionRecord {
    const s = this.session(id);
    if (on) s.starred = true; else delete s.starred;
    this.changed(s.id);
    return s;
  }

  /** One chat as a Markdown or JSON file (src/export.ts). */
  exportSession(id: string, format: "md" | "json"): { name: string; mime: string; body: string } {
    const s = this.session(id);
    const p = this.project(s.projectId);
    const saved = Boolean(this.opts.hosted) || p.logTranscripts;
    if (format === "json") return { name: exportFileName(s.title, s.createdAt, "json"), mime: "application/json; charset=utf-8", body: toJson({ ...s } as never, p) };
    return { name: exportFileName(s.title, s.createdAt, "md"), mime: "text/markdown; charset=utf-8", body: toMarkdown(s as never, p, { transcriptsSaved: saved }) };
  }

  /** Chat search over titles and messages (src/search.ts). projectId: only that project. */
  search(q: string, projectId?: string | null, limit = 50): (SearchHit & { transcriptsSaved: boolean })[] {
    const keeps = (pid: string) => Boolean(this.opts.hosted) || Boolean(this.projects.get(pid)?.logTranscripts);
    return searchSessions(this.sessions.values(), q, { projectId: projectId ?? null, limit })
      .filter((h) => this.projects.has(h.projectId))
      .map((h) => ({ ...h, transcriptsSaved: keeps(h.projectId) }));
  }

  session(id: string): SessionRecord {
    const s = this.sessions.get(id);
    if (!s) throw new HttpError(404, "session not found");
    return s;
  }

  createSession(projectId: string, opts: { title?: string; pin?: Tier | null; parentId?: string | null; resumeFrom?: string | null } = {}): SessionRecord {
    const project = this.project(projectId);
    // No explicit pin on a new top-level session: the global default (Settings › Model & effort) applies.
    const def = opts.pin === undefined && !opts.parentId && !opts.resumeFrom ? this.ui.defaults : NO_DEFAULTS;
    if (opts.pin === undefined && def.tier !== null) opts = { ...opts, pin: def.tier };
    const s: SessionRecord = {
      id: randomUUID(),
      projectId,
      parentId: opts.parentId ?? null,
      title: opts.title?.trim() || "New session",
      createdAt: new Date().toISOString(),
      status: "idle",
      router: {
        tier: opts.pin ?? 1, effort: "medium", floor: null, floorOverride: false, pinned: opts.pin ?? null,
        contextTokens: 0, turnsSinceSwitch: Infinity, atBoundary: true, escalationSignal: false,
      },
      costUSD: 0,
      turns: [],
      messages: [],
      lastReason: "not started",
      floorOverrideAt: null,
      claudeSessionId: null,
      importedFrom: opts.resumeFrom ?? null,
      seenUpTo: 0,
    };
    if (s.importedFrom) {
      s.messages.push({ role: "system", text: "Continuing an existing Claude Code session. The wrapper works on a copy (fork), so the original session is left unchanged. Its earlier messages aren't shown here.", at: s.createdAt });
      s.lastReason = "continued from Claude Code";
      s.router.contextTokens = 20_000; // unknown until the first turn; a moderate guess keeps switch previews honest
    }
    if (def.effort) s.effortPin = def.effort;
    if (def.external) {
      const agent = Boolean(this.opts.agent && def.external.supportsTools && project.path && isGitRepo(project.path));
      s.external = { model: def.external.model, label: def.external.label, agent };
      s.claudeMissedFrom = 0;
      s.lastReason = `other model: ${def.external.label} (your default)`;
    }
    if (def.tier !== null || def.effort || def.external) {
      const what = def.external ? def.external.label : [def.tier !== null ? MODELS[def.tier].label : "Auto", def.effort ? `${def.effort} effort` : null].filter(Boolean).join(", ");
      s.messages.push({ role: "system", text: `Started on your default: ${what}. Change it above the chat, or in Settings › Model & effort.`, at: s.createdAt });
      s.seenUpTo = s.messages.length;
    }
    this.sessions.set(s.id, s);
    this.changed(s.id);
    return s;
  }

  /**
   * Continue a Claude Code session from this computer in the dashboard, as the same conversation:
   * its earlier messages are shown, the next turn resumes it (not a copy), and anything added later
   * in Claude Code is pulled in by syncLinked. Continuing one that is already here opens that.
   */
  async continueClaudeCode(projectId: string, ccSessionId: string, title?: string): Promise<SessionRecord> {
    if (this.opts.hosted) throw new HttpError(400, "Continuing a Claude Code session needs the PC version of the dashboard: the session's conversation is only on your PC.");
    const p = this.project(projectId);
    const existing = [...this.sessions.values()].find((x) => x.linked && x.importedFrom === ccSessionId);
    if (existing) { await this.syncLinked(existing.id, { force: true }); return existing; }
    const read = this.opts.readTranscript;
    const t = read ? await read(ccSessionId, p.path) : { messages: [], mtimeMs: null };
    const s = this.createSession(projectId, { title: title || "Continued session", pin: null }); // stays on Claude Code, no default
    s.importedFrom = ccSessionId;
    s.claudeSessionId = ccSessionId;
    s.linked = true;
    const history = transcriptToChat(t.messages, (n, i) => describeTool(n, i, p.path), s.createdAt);
    const MAX = 200;
    if (history.length > MAX) s.messages.push({ role: "system", text: `${history.length - MAX} earlier messages aren't shown here; Claude still has the whole conversation.`, at: history[0]!.at });
    s.messages.push(...history.slice(-MAX));
    s.messages.push({ role: "system", text: t.messages.length
      ? `Continued from Claude Code: ${history.length} earlier message${history.length === 1 ? "" : "s"} above. This is the same conversation, not a copy: what you send here also shows in Claude Code (claude --resume ${ccSessionId}), and what you add there shows here. Don't send from both at once.`
      : `Continuing Claude Code session ${ccSessionId}. Its earlier messages couldn't be read, but Claude will still see them when you send.`, at: new Date().toISOString() });
    s.transcriptUuid = t.messages[t.messages.length - 1]?.uuid ?? null;
    s.seenUpTo = s.messages.length;
    s.lastReason = "continued from Claude Code";
    const last = history.filter((m) => m.role === "assistant" && m.tier !== undefined).pop();
    if (last?.tier !== undefined) s.router.tier = last.tier;
    s.router.contextTokens = 20_000; // unknown until the first turn; a moderate guess keeps switch previews honest
    this.syncChecked.set(s.id, t.mtimeMs);
    this.changed(s.id);
    return s;
  }

  /** Session file times last looked at by syncLinked, so an unchanged file isn't read again. */
  private syncChecked = new Map<string, number | null>();

  /**
   * A linked session: pull in turns added in Claude Code since the dashboard last looked, and drop
   * the idle Claude Code process here so the next turn reopens the conversation with them.
   * Returns how many messages were added.
   */
  async syncLinked(sessionId: string, o: { force?: boolean } = {}): Promise<number> {
    const s = this.sessions.get(sessionId);
    const read = this.opts.readTranscript;
    if (!s?.linked || !s.claudeSessionId || s.status === "running" || !read || this.opts.hosted) return 0;
    const p = this.projects.get(s.projectId);
    if (!p) return 0;
    const t = await read(s.claudeSessionId, p.path);
    if (!o.force && t.mtimeMs !== null && this.syncChecked.get(s.id) === t.mtimeMs) return 0;
    this.syncChecked.set(s.id, t.mtimeMs);
    if ((s.status as SessionStatus) === "running" || !t.messages.length) return 0; // a turn started while reading
    const lastUuid = t.messages[t.messages.length - 1]!.uuid;
    if (lastUuid === s.transcriptUuid) return 0;
    const after = messagesAfter(t.messages, s.transcriptUuid);
    s.transcriptUuid = lastUuid;
    const live = this.live.get(s.id);
    if (live) { this.live.delete(s.id); void live.close().catch(() => undefined); }
    const added = after ? transcriptToChat(after, (n, i) => describeTool(n, i, p.path)) : [];
    const now = new Date().toISOString();
    if (after === null) {
      s.messages.push({ role: "system", text: "This conversation was changed in Claude Code (rewound or compacted), so the messages here may not match it exactly. Claude works from Claude Code's version.", at: now });
    } else if (added.length) {
      s.messages.push({ role: "system", text: `Continued in Claude Code since you were last here: ${added.length} message${added.length === 1 ? "" : "s"} below.`, at: added[0]!.at });
      s.messages.push(...added);
    } else {
      return 0;
    }
    this.changed(s.id);
    return added.length;
  }

  /** After a turn here: remember where the shared conversation ends now, so it isn't pulled in again. */
  private async markLinkedSynced(s: SessionRecord): Promise<void> {
    const read = this.opts.readTranscript;
    const p = this.projects.get(s.projectId);
    if (!s.linked || !s.claudeSessionId || !read || !p) return;
    try {
      const t = await read(s.claudeSessionId, p.path);
      s.transcriptUuid = t.messages[t.messages.length - 1]?.uuid ?? s.transcriptUuid ?? null;
      this.syncChecked.set(s.id, t.mtimeMs);
    } catch { /* next sync re-reads */ }
  }

  routerConfig(projectId: string): RouterConfig {
    const p = this.project(projectId).policy;
    const turns = [...this.sessions.values()].filter((s) => s.projectId === projectId).map((s) => s.turns);
    return learnedConfig({ ...DEFAULT_CONFIG, margin: p.margin, minTurnsBetweenSwitches: p.minTurnsBetweenSwitches }, turns);
  }

  /** Classify, route, apply the decision, and run one turn. Resolves when the turn ends. */
  /** Attachments by id, checked for this chat. Throws a 400 the user can act on. */
  private attached(s: SessionRecord, ids: string[]): { meta: AttachmentMeta; data: Buffer }[] {
    if (!ids.length) return [];
    if (ids.length > ATTACH_LIMITS.perMessage) throw new HttpError(400, `At most ${ATTACH_LIMITS.perMessage} attachments per message.`);
    if (s.external) throw new HttpError(400, "Attachments work in Claude chats only for now. Switch this chat's model to Auto or a Claude model, then send again.");
    return [...new Set(ids)].map((id) => {
      const f = this.files.read(id);
      if (!f) throw new HttpError(400, "An attachment is no longer available (the app may have restarted). Attach it again.");
      return f;
    });
  }

  async send(sessionId: string, text: string, attachmentIds: string[] = []): Promise<TurnRecord> {
    const s = this.session(sessionId);
    if (s.status === "running") throw new HttpError(409, "a turn is already running; stop it first");
    const files = this.attached(s, attachmentIds);
    if (!text.trim() && files.length) text = files.length === 1 ? "Please look at the attached file." : "Please look at the attached files.";
    if (!text.trim()) throw new HttpError(400, "message is empty");
    this.precheck(sessionId);
    const parts = claudeParts(files);
    if (s.external) return this.sendExternal(s, text);
    if (s.linked) await this.syncLinked(s.id).catch(() => 0); // pick up anything sent in Claude Code first
    const project = this.project(s.projectId);
    const hosted = this.opts.hosted;
    if (hosted && project.path && !isDir(project.path) && project.repo && hosted.reclone) {
      s.messages.push({ role: "system", text: recloneNote(project.repo, s.id, hosted.restartReason ?? null), at: new Date().toISOString() });
      s.progress = { phase: "cloning", detail: project.repo, since: new Date().toISOString() };
      this.emit("progress", { sessionId: s.id, ...s.progress });
      this.changed(s.id);
      try {
        await hosted.reclone(project, s.id);
      } catch (e) {
        // Say it in the chat: this runs after the send was accepted, so nobody else would see it.
        s.progress = null;
        s.messages.push({ role: "system", text: `Couldn't clone ${project.repo}: ${e instanceof Error ? e.message : String(e)}. Send the message again to retry.`, at: new Date().toISOString() });
        this.changed(s.id);
        throw e;
      }
    }
    if (s.title === "New session") s.title = text.trim().slice(0, 60);

    const r = s.router;
    const pushback = PUSHBACK.test(text);
    // You said the last answer was wrong: Auto's pick for that kind of work was too low.
    const prev = s.turns[s.turns.length - 1];
    if (pushback && prev?.auto && prev.taskType && prev.tier < 3) this.learn(project, { taskType: prev.taskType, auto: prev.tier, chosen: (prev.tier + 1) as Tier, kind: "pushback" });
    if (prev) this.recordOutcome(project, prev, prev.ok && !prev.testsFailed && !pushback);
    const recent = s.messages.filter((m) => m.role === "user").slice(-3).map((m) => m.text.replace(/\s+/g, " ").slice(0, 200));
    // Start checkpoint: the first message of a session always gets the Haiku check, not only when the rules are unsure.
    const smart = await smartClassify(text, recent, project.policy.smartAuto && r.pinned === null ? this.side : null, { force: s.turns.length === 0 });
    // "Why this model" (src/trace.ts): every stage that touched the pick, in order.
    const trace = new Trace();
    const rules = classify(text);
    trace.add("rules", rules.tier, rules.matched.length ? `${rules.taskType} (matched ${rules.matched.length} hint${rules.matched.length === 1 ? "" : "s"}, confidence ${rules.confidence.toFixed(2)})` : `${rules.taskType} (no hints; confidence ${rules.confidence.toFixed(2)})`);
    if (smart.by === "haiku") trace.add("haiku", smart.tier, `${smart.taskType}: ${smart.why || "no reason given"}`);
    let c = r.pinned === null ? applyLearning(smart, project.learned) : smart;
    if ("learned" in c && c.learned) trace.add("corrections", c.tier, String(c.learned).replace(/^learned: /, ""));
    if (c.sessionFloor !== null) r.floor = (r.floor === null ? c.sessionFloor : Math.max(r.floor, c.sessionFloor)) as Tier;
    r.escalationSignal = pushback || r.escalationSignal;
    // Outcome learning: the cheapest model that keeps passing this kind of work here. Auto only,
    // only downward from Auto's pick, never below the floor, never on pushback.
    let outcomeNote = "";
    if (r.pinned === null && !pushback) {
      const sh = outcomeShift(project.outcomes, c.taskType, c.tier, r.floorOverride ? null : r.floor, bias(project.learned, c.taskType).delta > 0);
      // Results here back the pick, so the router acts on it rather than hedging to Sonnet.
      if (sh.tier !== c.tier) { c = { ...c, tier: sh.tier, confidence: Math.max(c.confidence, 0.85) }; outcomeNote = sh.note ?? ""; trace.add("outcomes", sh.tier, outcomeNote || "a cheaper model keeps passing this kind of work here"); }
    }
    if (r.pinned !== null) trace.add("pin", r.pinned, `you pinned ${MODELS[r.pinned].label}`);

    let d = route(r, c, this.routerConfig(s.projectId));
    trace.add("router", d.tier, d.reason);
    const notes = [c.by === "haiku" ? `Haiku check: ${c.why || c.taskType}` : "", "learned" in c && c.learned ? c.learned : "", outcomeNote].filter(Boolean);
    if (notes.length) d = { ...d, reason: `${d.reason} (${notes.join("; ")})` };
    const floor = r.floorOverride ? null : r.floor;
    if (d.tier > project.policy.maxTier && (floor === null || floor <= project.policy.maxTier) && r.pinned === null) {
      const cap = project.policy.maxTier;
      d = cap === r.tier
        ? { ...d, tier: cap, switched: false, direction: "none", handoff: null, rebuildCost: 0, reason: `${d.reason}; capped at ${MODELS[cap].label} by project policy` }
        : { ...d, tier: cap, switched: true, direction: cap > r.tier ? "up" : "down", handoff: "full", rebuildCost: coldLoadCost(cap, r.contextTokens), reason: `${d.reason}; capped at ${MODELS[cap].label} by project policy` };
      trace.add("cap", cap, `highest auto model is ${MODELS[cap].label}`);
    }

    // Spend caps (src/caps.ts), checked again now that this message's floor is known.
    const spendCap = this.capCheck(s);
    if (spendCap.action === "pause") {
      const at = new Date().toISOString();
      s.messages.push({ role: "user", text, at }, { role: "system", text: `Not sent. ${spendCap.message}`, at });
      this.changed(s.id);
      throw new HttpError(402, spendCap.message);
    }
    if (spendCap.action === "cheaper" && d.tier > 0) {
      const reason = `${d.reason}; ${spendCap.note}`;
      d = r.tier === 0
        ? { ...d, tier: 0, switched: false, direction: "none", handoff: null, rebuildCost: 0, reason }
        : { ...d, tier: 0, switched: true, direction: "down", handoff: "full", rebuildCost: coldLoadCost(0, r.contextTokens), reason };
      trace.add("spendcap", 0, spendCap.note);
    }
    if (spendCap.action === "cheaper") this.cheaperTurn.add(s.id); else this.cheaperTurn.delete(s.id);

    if (s.effortPin) { d = { ...d, effort: s.effortPin, reason: `${d.reason}; effort ${s.effortPin} (set by you)` }; trace.add("effort", d.tier, `effort ${s.effortPin}, set by you`); }

    // The first turn of a session isn't a switch: there's no cache to lose yet.
    if (s.turns.length === 0 && !this.live.has(s.id) && d.switched) {
      d = { ...d, switched: false, direction: "none", handoff: null, rebuildCost: 0, reason: `start on ${MODELS[d.tier].label}: ${d.reason.replace(/^up: |^down: /, "")}` };
    }

    let ws: WrappedSession | undefined = this.live.get(s.id);
    let outgoing = text;
    if (!ws) {
      ws = this.spawn(s, d.tier, d.effort);
      if (this.needsRecap.has(s.id)) {
        this.needsRecap.delete(s.id);
        const recap = hosted?.recap?.(s.messages) ?? "";
        if (recap) ws.pendingSeed = recap;
      }
    } else if (d.switched && d.handoff === "summary") {
      ws = await this.replace(s, ws, d.tier, "summary", d.reason);
    } else {
      await ws.setTier(d.tier, d.reason);
      await ws.setEffort(d.effort, d.reason);
    }
    // The floor or the setting may have changed since the session started.
    await ws.setCompactWindow(this.compactFor(s)).catch(() => undefined);
    if (ws.pendingSeed) {
      outgoing = seedMessage(ws.pendingSeed, text);
      ws.pendingSeed = null;
    } else if (s.claudeMissedFrom != null) {
      outgoing = otherModelsNote(s.messages.slice(s.claudeMissedFrom), text);
    }
    s.claudeMissedFrom = null;
    outgoing = withTextFiles(outgoing, parts.text);

    const from = { tier: r.tier, effort: r.effort };
    const why = d.switched ? shortWhy({ reason: d.reason, taskType: c.taskType, pushback }) : undefined;
    r.tier = d.tier;
    r.effort = d.effort;
    r.turnsSinceSwitch = d.switched ? 0 : r.turnsSinceSwitch + 1;
    r.escalationSignal = false;
    s.lastReason = d.reason;
    s.status = "running";
    s.messages.push({ role: "user", text, at: new Date().toISOString(), ...(files.length ? { attachments: files.map((f) => f.meta) } : {}) });
    s.seenUpTo = s.messages.length; // writing to it means everything up to here was seen
    if (d.switched) {
      s.messages.push({ role: "system", text: `Switched ${d.direction} to ${MODELS[d.tier].label} (${d.handoff ?? "full"} handoff): ${d.reason}`, at: new Date().toISOString(),
        switch: { from: from.tier, to: d.tier, fromEffort: from.effort, toEffort: d.effort, by: r.pinned !== null ? "you" : "auto", why: why! } });
    }
    if (s.turns.length === 0 && !s.parentId) {
      const paid = this.opts.claudePaid?.() ?? false;
      s.messages.push({ role: "system", text: `Start check: ${MODELS[d.tier].label} · ${d.effort}. ${d.reason.replace(/^start on [^:]+: /, "")}. ${paid ? "Billed to the API key." : "No extra cost (plan)."} Checks during the turn can move it up if tests keep failing.`, at: new Date().toISOString() });
    }
    // Effort is known now, so the reply shows model and effort while it streams.
    const reply: ChatMessage = { role: "assistant", text: "", at: new Date().toISOString(), tier: d.tier, effort: d.effort };
    s.messages.push(reply);
    this.changed(s.id);

    // Progress the UI shows while waiting: starting → thinking → running a tool → writing.
    const progress = (phase: string, detail = "") => { s.progress = { phase, detail, since: new Date().toISOString() }; this.emit("progress", { sessionId: s.id, ...s.progress }); };
    progress(this.live.has(s.id) && ws.sessionId ? "thinking" : "starting");
    let streamed = 0; // characters already shown from partial messages for the current assistant message
    const watch = new TestWatch();
    const hostedCap = this.opts.hosted;
    const spend = new TurnSpendGuard(turnCeiling({
      turnCapUSD: project.policy.turnCapUSD ?? 0, budgetUSD: project.policy.budgetUSD, projectMonthUSD: this.monthSpend(project.id),
      ...(hostedCap ? { hostedCapUSD: hostedCap.monthlyBudgetUSD, hostedMonthUSD: this.monthSpend() } : {}),
      extra: capRemaining(this.capStatus(s.id)),
    }), c.costUSD);
    const onEvent = (e: unknown) => {
      const ev = e as { type: string; message?: SdkLike; preTokens?: number; postTokens?: number | null };
      if (ev.type === "compacted") {
        const k = (n: number) => `${Math.round(n / 1000)}K`;
        s.messages.push({ role: "system", at: new Date().toISOString(), text: `Context trimmed: Claude Code summarized the older turns (${k(ev.preTokens ?? 0)}${ev.postTokens ? ` → ${k(ev.postTokens)}` : ""} tokens), so each turn from here sends less. Turn this off under Settings › Trim long chats.` });
        this.changed(s.id);
        return;
      }
      const m = ev.message;
      if (ev.type !== "message" || !m) return;
      this.notePlan(m);
      if (m.type === "system" && m.subtype === "init") progress("thinking");
      if (m.type === "stream_event" && m.parent_tool_use_id === null) {
        const se = m.event;
        if (se?.type === "content_block_delta" && se.delta?.type === "text_delta" && se.delta.text) {
          if (s.progress?.phase !== "writing") progress("writing");
          reply.text += se.delta.text;
          streamed += se.delta.text.length;
          this.emit("delta", { sessionId: s.id, text: se.delta.text });
        } else if (se?.type === "content_block_start" && se.content_block?.type === "tool_use") {
          progress("tool", se.content_block.name ?? "");
        } else if (se?.type === "content_block_start" && se.content_block?.type === "thinking") {
          progress("thinking");
        }
      }
      if (m.type === "assistant" && spend.add(requestCost(ws!.tier, m.message?.usage)) && spend.ceiling) {
        s.messages.push({ role: "system", at: new Date().toISOString(), text: `Stopped this turn: it had spent about $${spend.spentUSD.toFixed(2)}, past ${spend.ceiling.why}. File edits or commands it already ran stay as they are. Raise the cap under Settings to let longer turns finish.` });
        this.changed(s.id);
        void ws!.interrupt().catch(() => undefined);
      }
      if (m.type === "assistant" && m.parent_tool_use_id === null) {
        for (const b of m.message?.content ?? []) {
          if (b.type === "tool_use") {
            watch.onToolUse(b.id, b.name, b.input);
            const step = describeTool(b.name ?? "tool", b.input ?? {}, project.path);
            (reply.steps ??= []).push(step);
            this.emit("step", { sessionId: s.id, text: step });
            progress("tool", step);
          }
          if (b.type === "text" && b.text && streamed === 0) {
            // No partial messages for this one (older Claude Code, or the demo): show it whole.
            reply.text += b.text;
            this.emit("delta", { sessionId: s.id, text: b.text });
          }
        }
        streamed = 0;
      }
      if (m.type === "user" && m.parent_tool_use_id === null) {
        progress("thinking");
        for (const b of m.message?.content ?? []) {
          if (b.type === "tool_result" && watch.onToolResult(b.tool_use_id, b.is_error) === "fail" && watch.streak >= 2) {
            void this.midTurnCheckpoint(s, ws!, c, `tests failed ${watch.streak} times in a row`).catch(() => undefined);
          }
        }
      }
    };
    ws.on("event", onEvent);
    const sys = (msg: string) => s.messages.push({ role: "system", text: msg, at: new Date().toISOString() });
    // A quiet turn is normal while Claude reads files, but say so rather than look frozen.
    const slow = setTimeout(() => {
      if (s.status === "running" && !reply.text) { sys("Still waiting for Claude: nothing back after 2 minutes. Big tasks can take a while; Force stop cancels it."); this.changed(s.id); }
    }, 120_000);
    try {
      let end = await ws.send(outgoing, parts.blocks);
      // Reopening the earlier conversation failed (usually: it was started in a different folder).
      // Start a fresh conversation once, rather than failing every message from now on.
      if (!end.ok && /No conversation found/i.test(`${ws.lastError ?? ""} ${end.text}`) && (s.claudeSessionId || s.importedFrom)) {
        void ws.close().catch(() => undefined);
        sys("Couldn't reopen this session's earlier conversation in Claude Code (it was probably started in a different folder, or deleted). Continuing as a new conversation, so Claude won't remember the earlier messages.");
        ws.off("event", onEvent);
        this.live.delete(s.id);
        s.claudeSessionId = null;
        ws = this.spawn(s, d.tier, d.effort, { fresh: true });
        ws.on("event", onEvent);
        reply.text = "";
        end = await ws.send(outgoing, parts.blocks);
      }
      const t = end.turn;
      const allInput = t.input + t.cacheRead + t.cacheWrite;
      const rec: TurnRecord = {
        // A checkpoint during the turn may have moved it up: record where it ended.
        at: new Date().toISOString(), tier: ws.tier, effort: d.effort, reason: ws.tier !== d.tier ? s.lastReason : d.reason, switched: d.switched || ws.tier !== d.tier,
        direction: d.direction, handoff: d.handoff, tokens: t, costUSD: end.costUSD + c.costUSD,
        cacheHit: allInput > 0 ? t.cacheRead / allInput : 0, ok: end.ok,
        taskType: c.taskType, auto: r.pinned === null, classifiedBy: c.by, classifierCostUSD: c.costUSD, trace: trace.steps,
        ...(watch.streak > 0 ? { testsFailed: true } : {}),
        ...(this.planForTurn() ? { plan: this.planForTurn()! } : {}),
        ...(ws.tier !== d.tier ? { why: shortWhy({ reason: s.lastReason, taskType: c.taskType }) } : why ? { why } : {}),
      };
      // A checkpoint had to move this turn up: the model it started on didn't manage it.
      if (ws.tier > d.tier) this.recordOutcome(project, { tier: d.tier, taskType: c.taskType }, false);
      s.turns.push(rec);
      s.costUSD += rec.costUSD;
      this.checkAlerts(s);
      reply.effort = d.effort;
      reply.tier = ws.tier; // a checkpoint may have moved the rest of the turn up
      reply.costUSD = end.costUSD;
      if (ws.sessionId) s.claudeSessionId = ws.sessionId;
      if (s.linked && s.claudeSessionId !== s.importedFrom) {
        // A summary handoff (or a failed reopen) started a new conversation: it's on its own now.
        s.linked = false;
        sys("This session now runs in a new conversation (the model switch started one), so it no longer stays in step with the Claude Code session it came from.");
      } else if (s.linked) {
        await this.markLinkedSynced(s);
      }
      r.contextTokens = ws.contextTokens || r.contextTokens;
      r.atBoundary = end.ok;
      if (!end.ok) {
        const why = ws.lastError ?? end.text;
        if (ws.dead) this.live.delete(s.id); // next message starts Claude Code again
        if (!reply.text) reply.text = "(no reply)";
        if (isAuthError(`${reply.text} ${why}`)) {
          sys(`Claude Code isn't signed in for this app, so Claude didn't get your message. Fix: open PowerShell in the claudeWrapper folder, run  ${loginCommand()}  and sign in with your Claude account. Then click "Check again" in the banner at the top and send your message again.`);
          this.emit("auth", { sessionId: s.id });
        } else if ((s.status as SessionRecord["status"]) !== "stopped") { // Force stop already explained itself
          sys(explainFailure(why, project.path));
        }
      }
      if (hosted?.afterTurn && project.path) {
        try {
          const pushed = await hosted.afterTurn(project.path, s.id, s.turns.length);
          if (pushed) sys(pushed.note);
        } catch (e) {
          sys(`Couldn't save Claude's changes to GitHub: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return rec;
    } catch (e) {
      this.live.delete(s.id);
      if (!reply.text) reply.text = "(no reply)";
      sys(explainFailure(e instanceof Error ? e.message : String(e), project.path));
      throw e;
    } finally {
      clearTimeout(slow);
      ws.off("event", onEvent);
      s.progress = null;
      if (s.status === "running") s.status = "idle";
      this.changed(s.id);
    }
  }

  /**
   * "Test connection": one tiny Haiku turn ("reply OK") through exactly the same path as a real
   * session, in the project folder if given. Not saved to Claude Code's history.
   */
  async connectionTest(projectId?: string, timeoutMs = 90_000): Promise<{ ok: boolean; reply: string; error: string | null; seconds: number; costUSD: number; folder: string }> {
    const p = projectId ? this.project(projectId) : null;
    const folder = p?.path && isDir(p.path) ? p.path : tmpdir();
    const t0 = Date.now();
    const ws = new WrappedSession({ cwd: folder, tier: 0, effort: "low", permissionMode: "plan", extra: { persistSession: false, maxTurns: 1 }, ...(this.queryFn ? { queryFn: this.queryFn } : {}) });
    let reply = "";
    ws.on("event", (e: { type: string; message?: { type: string; message?: { content?: { type: string; text?: string }[] } } }) => {
      if (e.type === "message" && e.message?.type === "assistant") for (const b of e.message.message?.content ?? []) if (b.type === "text" && b.text) reply += b.text;
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((done) => { timer = setTimeout(() => done(null), timeoutMs); });
    try {
      const end = await Promise.race([ws.send("This is a connection test. Reply with the single word OK."), timeout]);
      if (!end) return { ok: false, reply: reply.trim(), error: `no answer within ${Math.round(timeoutMs / 1000)} seconds`, seconds: (Date.now() - t0) / 1000, costUSD: 0, folder };
      const error = end.ok ? null : (ws.lastError ?? end.text);
      return { ok: end.ok, reply: reply.trim().slice(0, 200), error, seconds: (Date.now() - t0) / 1000, costUSD: end.costUSD, folder };
    } catch (e) {
      return { ok: false, reply: reply.trim(), error: e instanceof Error ? e.message : String(e), seconds: (Date.now() - t0) / 1000, costUSD: 0, folder };
    } finally {
      clearTimeout(timer);
      void ws.close().catch(() => undefined);
    }
  }

  // ---------- side-by-side compare (roadmap 6) ----------

  /**
   * Send one prompt to 2-3 models at once, from a chat. Each model gets the prompt plus the chat's
   * recent messages as text, and runs read-only (Claude in plan mode: it can read the project but
   * not change it; other models have no tools). Every column is a hidden child session of the
   * chat, so its cost counts toward spend, caps and the Costs tab like any other turn.
   * models: "0"-"3" for Claude tiers, "ext:<openrouter id>" for other models.
   */
  compare(sessionId: string, text: string, models: string[], effort: Effort = "medium", withContext = true): { group: string; sessions: string[] } {
    const parent = this.session(sessionId);
    const project = this.project(parent.projectId);
    if (!text.trim()) throw new HttpError(400, "Type what to ask the models.");
    const picks = [...new Set(models)];
    if (picks.length < 2 || picks.length > 3) throw new HttpError(400, "Pick 2 or 3 models to compare.");
    const cap = this.capCheck(parent);
    if (cap.action !== "allow") throw new HttpError(402, cap.action === "pause" ? cap.message : `${cap.note.replace(/; cheaper mode.*/, "")}, so comparisons are paused (they would run models above Haiku).`);
    const x = this.opts.external;
    const specs = picks.map((m) => {
      if (m.startsWith("ext:")) {
        if (!x?.configured()) throw new HttpError(400, "Other models need an OpenRouter key. See Help › Other models.");
        return { kind: "ext" as const, model: m.slice(4), label: m.slice(4).split("/").pop() ?? m.slice(4) };
      }
      const t = Number(m);
      if (!Number.isInteger(t) || !(t in MODELS)) throw new HttpError(400, `unknown model ${m}`);
      return { kind: "claude" as const, tier: t as Tier, model: MODELS[t as Tier].id, label: MODELS[t as Tier].label };
    });
    const context = withContext ? compareContext(parent.messages) : "";
    const prompt = context ? `${context}\n\nNow answer this:\n${text}` : text;
    const group = randomUUID();
    const kids = specs.map((sp) => {
      const k = this.createSession(project.id, { parentId: parent.id, title: `Compare · ${sp.label}: ${text.trim().slice(0, 40)}`, pin: sp.kind === "claude" ? sp.tier : null });
      k.compare = { group, label: sp.label, model: sp.model };
      k.status = "running";
      k.messages.push({ role: "user", text, at: new Date().toISOString() });
      return { k, sp };
    });
    this.changed();
    for (const { k, sp } of kids) {
      const started = Date.now();
      const run = sp.kind === "claude" ? this.compareClaude(k, project, sp.tier, effort, prompt) : this.compareExternal(k, sp.model, sp.label, prompt);
      void run.then((err) => {
        k.compare = { ...k.compare!, seconds: Math.round((Date.now() - started) / 100) / 10, error: err };
        k.status = err ? "stopped" : "idle";
        k.progress = null;
        this.checkAlerts(k);
        this.changed(k.id);
      });
    }
    return { group, sessions: kids.map((x) => x.k.id) };
  }

  /** The columns of a comparison, for the UI. */
  compareGroup(group: string): { group: string; done: boolean; columns: { sessionId: string; label: string; model: string; status: SessionStatus; text: string; costUSD: number; seconds: number | null; error: string | null; tier: Tier | null; external: boolean }[] } {
    const cols = [...this.sessions.values()].filter((s) => s.compare?.group === group).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (!cols.length) throw new HttpError(404, "comparison not found");
    return {
      group,
      done: cols.every((c) => c.status !== "running"),
      columns: cols.map((c) => ({
        sessionId: c.id, label: c.compare!.label, model: c.compare!.model, status: c.status,
        text: [...c.messages].reverse().find((m) => m.role === "assistant")?.text ?? "",
        costUSD: c.costUSD, seconds: c.compare!.seconds ?? null, error: c.compare!.error ?? null,
        tier: c.router.pinned, external: c.router.pinned === null,
      })),
    };
  }

  private async compareClaude(k: SessionRecord, project: Project, tier: Tier, effort: Effort, prompt: string): Promise<string | null> {
    const folder = project.path && isDir(project.path) ? project.path : tmpdir();
    const reply: ChatMessage = { role: "assistant", text: "", at: new Date().toISOString(), tier, effort };
    k.messages.push(reply);
    const ws = new WrappedSession({ cwd: folder, tier, effort, permissionMode: "plan", extra: { persistSession: false, maxTurns: 12 }, ...(this.queryFn ? { queryFn: this.queryFn } : {}) });
    let streamed = 0;
    ws.on("event", (e: { type: string; message?: SdkLike }) => {
      const m = e.message;
      if (e.type !== "message" || !m) return;
      if (m.type === "stream_event" && m.parent_tool_use_id === null && m.event?.type === "content_block_delta" && m.event.delta?.type === "text_delta" && m.event.delta.text) {
        reply.text += m.event.delta.text; streamed += m.event.delta.text.length; this.emit("delta", { sessionId: k.id, text: m.event.delta.text });
      }
      if (m.type === "assistant" && m.parent_tool_use_id === null) {
        for (const b of m.message?.content ?? []) if (b.type === "text" && b.text && streamed === 0) { reply.text += b.text; this.emit("delta", { sessionId: k.id, text: b.text }); }
        streamed = 0;
      }
    });
    try {
      const end = await ws.send(prompt);
      const t = end.turn;
      const all = t.input + t.cacheRead + t.cacheWrite;
      const rec: TurnRecord = { at: new Date().toISOString(), tier, effort, reason: "side-by-side compare", switched: false, direction: "none", handoff: null, tokens: t, costUSD: end.costUSD, cacheHit: all > 0 ? t.cacheRead / all : 0, ok: end.ok, auto: false };
      k.turns.push(rec);
      k.costUSD += rec.costUSD;
      reply.costUSD = rec.costUSD;
      if (!end.ok) return (ws.lastError ?? end.text ?? "failed").slice(0, 300);
      return null;
    } catch (e) {
      return (e instanceof Error ? e.message : String(e)).slice(0, 300);
    } finally {
      void ws.close().catch(() => undefined);
    }
  }

  private async compareExternal(k: SessionRecord, model: string, label: string, prompt: string): Promise<string | null> {
    const x = this.opts.external!;
    const reply: ChatMessage = { role: "assistant", text: "", at: new Date().toISOString(), model: label };
    k.messages.push(reply);
    try {
      const res = await x.chat(model, [{ role: "user", content: prompt }], { system: externalSystemPrompt(label), sessionId: k.id, onDelta: (t) => { reply.text += t; this.emit("delta", { sessionId: k.id, text: t }); } });
      const rec: TurnRecord = {
        at: new Date().toISOString(), tier: k.router.tier, effort: k.router.effort, reason: `side-by-side compare: ${label}`, switched: false, direction: "none", handoff: null,
        tokens: { input: Math.max(0, res.inputTokens - (res.cacheReadTokens ?? 0) - (res.cacheWriteTokens ?? 0)), cacheRead: res.cacheReadTokens ?? 0, cacheWrite: res.cacheWriteTokens ?? 0, output: res.outputTokens },
        costUSD: res.costUSD, cacheHit: 0, ok: true, auto: false, externalModel: model,
      };
      k.turns.push(rec);
      k.costUSD += rec.costUSD;
      reply.costUSD = rec.costUSD;
      return null;
    } catch (e) {
      return (e instanceof Error ? e.message : String(e)).slice(0, 300);
    }
  }

  /** Checks that can fail before a turn starts, so the API can answer with an error right away. */
  precheck(sessionId: string, attachmentIds: string[] = []): void {
    const s = this.session(sessionId);
    this.attached(s, attachmentIds);
    if (s.status === "running") throw new HttpError(409, "a turn is already running; stop it first");
    const p = this.project(s.projectId);
    const h = this.opts.hosted;
    const cap = this.capCheck(s);
    if (cap.action === "pause") throw new HttpError(402, cap.message);
    // The project budget applies on the PC too (Settings said "new messages stop at 100%", but only hosted did).
    const pm = this.monthSpend(p.id);
    if (p.policy.budgetUSD > 0 && pm >= p.policy.budgetUSD) throw new HttpError(402, `${p.name} has spent $${pm.toFixed(2)} this month, which reaches its budget of $${p.policy.budgetUSD.toFixed(2)}. Raise the budget under Settings › Budget to continue.`);
    if (h) {
      const month = this.monthSpend();
      if (month >= h.monthlyBudgetUSD) throw new HttpError(402, `This month's spend ($${month.toFixed(2)}) has reached the dashboard's monthly cap of $${h.monthlyBudgetUSD.toFixed(2)}. Raise CW_MONTHLY_BUDGET_USD in wrangler.jsonc and deploy again to continue.`);
      if (p.path && !isDir(p.path) && p.repo && h.reclone) return; // cloned again when the message is sent
    }
    if (this.opts.validatePaths && p.path && !isDir(p.path)) {
      throw new HttpError(400, `The project folder ${p.path} doesn't exist any more (moved or renamed?). Update "Working folder" under Project settings on the left, then send again.`);
    }
  }

  async stop(sessionId: string): Promise<void> {
    const s = this.session(sessionId);
    const ws = this.live.get(s.id);
    if (ws && s.status === "running") await ws.interrupt();
    this.externalAbort.get(s.id)?.abort();
    for (const [id, a] of this.asks) if (a.sessionId === s.id) { this.asks.delete(id); a.resolve("expired"); }
    s.status = "stopped";
    s.messages.push({ role: "system", text: "Force stopped by user. If a file edit or command was running, check its result before continuing.", at: new Date().toISOString() });
    s.seenUpTo = s.messages.length; // the user stopped it, so there's nothing new to tell them
    this.changed(s.id);
  }

  /** Cost preview for a manual switch (design §3). */
  preview(sessionId: string, tier: Tier): { tier: Tier; model: string; contextTokens: number; fullCost: number; summaryCost: number | null; recommended: HandoffMode; blockedByFloor: boolean; floor: Tier | null } {
    const s = this.session(sessionId);
    const r = s.router;
    const cfg = this.routerConfig(s.projectId);
    const full = coldLoadCost(tier, r.contextTokens);
    const h = handoffCost(tier, r.contextTokens, cfg, true);
    const floor = r.floorOverride ? null : r.floor;
    return {
      tier, model: MODELS[tier].id, contextTokens: r.contextTokens, fullCost: full,
      summaryCost: h.mode === "summary" ? h.cost : r.contextTokens > cfg.summaryHandoffAbove ? h.cost : null,
      recommended: h.mode, blockedByFloor: floor !== null && tier < floor, floor,
    };
  }

  /** Force stop (if running) and switch model (design §5.4). */
  async forceSwitch(sessionId: string, tier: Tier, mode: HandoffMode): Promise<SessionRecord> {
    const s = this.session(sessionId);
    const r = s.router;
    const floor = r.floorOverride ? null : r.floor;
    if (floor !== null && tier < floor) throw new HttpError(409, `below the ${MODELS[floor].label} floor for this session; override the floor first`);
    const ws = this.live.get(s.id);
    const fromTier = r.tier;
    if (ws) {
      if (mode === "summary" && !ws.sessionId) mode = "full";
      await this.replace(s, ws, tier, mode, "manual switch");
    }
    if (mode === "summary") r.contextTokens = DEFAULT_CONFIG.summaryTokens;
    r.tier = tier;
    r.turnsSinceSwitch = 0;
    this.learnFromManual(s, tier, "switch");
    if (r.pinned !== null) r.pinned = tier; // a manual switch on a pinned session moves the pin
    s.status = "idle";
    s.lastReason = `manual switch to ${MODELS[tier].label} (${mode})`;
    s.messages.push({ role: "system", text: `Switched to ${MODELS[tier].label} by user (${mode} handoff).`, at: new Date().toISOString(),
      ...(fromTier !== tier ? { switch: { from: fromTier, to: tier, by: "you" as const, why: "you switched it" } } : {}) });
    this.changed(s.id);
    return s;
  }

  pin(sessionId: string, tier: Tier | null): SessionRecord {
    const s = this.session(sessionId);
    if (tier !== null) this.learnFromManual(s, tier, "pin");
    s.router.pinned = tier;
    s.messages.push({ role: "system", text: tier === null ? "Pin removed; automatic routing is on." : `Pinned to ${MODELS[tier].label}. Automatic routing is off (the security/schema floor still applies).`, at: new Date().toISOString() });
    this.changed(s.id);
    return s;
  }

  /** Fix the effort for every turn of this session (null: let the router decide again). */
  setEffort(sessionId: string, effort: Effort | null): SessionRecord {
    const s = this.session(sessionId);
    s.effortPin = effort;
    s.messages.push({ role: "system", text: effort === null ? "Effort back to automatic." : `Effort set to ${effort} for this session.`, at: new Date().toISOString() });
    this.changed(s.id);
    return s;
  }

  // ---------- other models (OpenRouter) ----------

  /** Is a non-Claude provider set up, and which models does it offer? */
  async externalModels(): Promise<{ configured: boolean; models: ExternalModel[]; error?: string }> {
    const x = this.opts.external;
    if (!x) return { configured: false, models: [] };
    try {
      return { configured: x.configured(), models: await x.models() };
    } catch (e) {
      return { configured: x.configured(), models: [], error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Move this chat to a non-Claude model (plain chat), or back to Claude with model = null. */
  async setExternal(sessionId: string, model: string | null): Promise<SessionRecord> {
    const s = this.session(sessionId);
    if (s.status === "running") throw new HttpError(409, "a turn is running; stop it first");
    const at = new Date().toISOString();
    if (model === null) {
      if (!s.external) return s;
      s.external = null;
      s.messages.push({ role: "system", text: "Back to Claude, with tools and the project's files. Claude is told what the other model said.", at });
    } else {
      const x = this.opts.external;
      if (!x?.configured()) throw new HttpError(400, "Other models need an OpenRouter key. See Help › Other models.");
      const m = (await x.models()).find((y) => y.id === model);
      if (!m) throw new HttpError(404, `model ${model} isn't offered`);
      if (!s.external && s.claudeMissedFrom == null) s.claudeMissedFrom = s.messages.length;
      const project = this.project(s.projectId);
      const agent = Boolean(this.opts.agent && m.supportsTools && project.path && isGitRepo(project.path));
      s.external = { model: m.id, label: m.name, agent };
      s.messages.push({ role: "system", at, text: agent
        ? `Now working with ${m.name} in agent mode: it reads and edits a scratch copy of ${project.name} and asks before running commands or spending. Nothing reaches your folder until you press Apply. If it gets stuck, Claude takes over. Pick Auto to go back to Claude.`
        : `Now chatting with ${m.name} (plain chat: no tools, can't see or change files${m.supportsTools && this.opts.agent ? "; agent mode needs the project folder to be a git repository" : ""}). Auto and the security floor apply only to Claude. Pick a Claude model or Auto to go back.` });
    }
    s.lastReason = s.external ? `other model: ${s.external.label}` : "back to Claude";
    this.changed(s.id);
    return s;
  }

  private async sendExternal(s: SessionRecord, text: string): Promise<TurnRecord> {
    if (s.external?.agent && this.opts.agent) return this.sendAgent(s, text);
    const x = this.opts.external;
    const ext = s.external!;
    if (!x?.configured()) throw new HttpError(400, "Other models need an OpenRouter key. See Help › Other models.");
    const project = this.project(s.projectId);
    if (s.title === "New session") s.title = text.trim().slice(0, 60);
    s.status = "running";
    s.messages.push({ role: "user", text, at: new Date().toISOString() });
    s.seenUpTo = s.messages.length;
    const cut = historyCut(s.messages);
    const history = cut.turns;
    let system = externalSystemPrompt(project.name);
    let summaryCost = 0;
    if (cut.dropped.length && project.policy.trimContext) {
      // Older turns fell out of the budget: fold them into a summary (kept, and redone only when the cut moves).
      const have = s.externalSummary;
      if (this.summarizer && (!have || have.upTo < cut.dropped.length)) {
        s.progress = { phase: "thinking", detail: "summarizing older turns", since: new Date().toISOString() };
        this.emit("progress", { sessionId: s.id, ...s.progress });
        const fresh = have && have.upTo <= cut.dropped.length ? cut.dropped.slice(have.upTo) : cut.dropped;
        const r = await this.summarizer(have && have.upTo <= cut.dropped.length ? have.text : null, fresh).catch(() => null);
        if (r) { s.externalSummary = { upTo: cut.dropped.length, text: r.text }; summaryCost = r.costUSD; }
      }
      // A summary that covers more than was dropped (the chat got shorter?) is still about older turns: keep using it.
      system = withSummary(system, s.externalSummary?.text);
    }
    const reply: ChatMessage = { role: "assistant", text: "", at: new Date().toISOString(), model: ext.label };
    s.messages.push(reply);
    s.progress = { phase: "thinking", detail: "", since: new Date().toISOString() };
    this.emit("progress", { sessionId: s.id, ...s.progress });
    this.changed(s.id);
    const abort = new AbortController();
    this.externalAbort.set(s.id, abort);
    let ok = true;
    let res: ExternalResult = { text: "", inputTokens: 0, outputTokens: 0, costUSD: 0 };
    try {
      res = await x.chat(ext.model, history, {
        system,
        sessionId: s.id,
        signal: abort.signal,
        onDelta: (t) => {
          if (s.progress?.phase !== "writing") { s.progress = { phase: "writing", detail: "", since: new Date().toISOString() }; this.emit("progress", { sessionId: s.id, ...s.progress }); }
          reply.text += t;
          this.emit("delta", { sessionId: s.id, text: t });
        },
      });
    } catch (e) {
      ok = false;
      if (!abort.signal.aborted) s.messages.push({ role: "system", text: `${ext.label} didn't answer: ${(e instanceof Error ? e.message : String(e)).slice(0, 400)}. Send again, or pick another model.`, at: new Date().toISOString() });
    } finally {
      this.externalAbort.delete(s.id);
    }
    const rec: TurnRecord = {
      at: new Date().toISOString(), tier: s.router.tier, effort: s.router.effort, reason: `other model: ${ext.label}`, switched: false,
      direction: "none", handoff: null,
      tokens: { input: Math.max(0, res.inputTokens - (res.cacheReadTokens ?? 0) - (res.cacheWriteTokens ?? 0)), cacheRead: res.cacheReadTokens ?? 0, cacheWrite: res.cacheWriteTokens ?? 0, output: res.outputTokens },
      costUSD: res.costUSD + summaryCost, cacheHit: res.inputTokens > 0 ? (res.cacheReadTokens ?? 0) / res.inputTokens : 0, ok, auto: false, externalModel: ext.model,
      ...(res.cacheDiscountUSD !== undefined ? { cacheSavedUSD: res.cacheDiscountUSD } : {}),
    };
    s.turns.push(rec);
    s.costUSD += rec.costUSD;
    reply.costUSD = rec.costUSD;
    this.checkAlerts(s);
    if (s.status === "running") s.status = "idle";
    s.progress = null;
    s.lastReason = rec.reason;
    this.changed(s.id);
    return rec;
  }

  // ---------- agent mode (docs/agent-harness.md) ----------

  /** Post a question with buttons in the chat and wait for the press. */
  private askUser(s: SessionRecord, kind: AskCard["kind"], text: string, options: AskCard["options"]): Promise<string> {
    const card: AskCard = { id: randomUUID(), kind, options };
    s.messages.push({ role: "system", text, at: new Date().toISOString(), ask: card });
    s.progress = { phase: "waiting", detail: "for you", since: new Date().toISOString() };
    this.emit("progress", { sessionId: s.id, ...s.progress });
    this.changed(s.id);
    return new Promise((resolve) => this.asks.set(card.id, { sessionId: s.id, resolve: (a) => { card.answer = a; this.changed(s.id); resolve(a); } }));
  }

  /** A button was pressed on a question card. */
  async answer(sessionId: string, askId: string, option: string): Promise<SessionRecord> {
    const s = this.session(sessionId);
    const msg = s.messages.find((m) => m.ask?.id === askId);
    if (!msg?.ask) throw new HttpError(404, "no such question");
    if (msg.ask.answer) throw new HttpError(409, "already answered");
    if (!msg.ask.options.some((o) => o.id === option)) throw new HttpError(400, "not one of the options");
    const waiting = this.asks.get(askId);
    if (waiting) { this.asks.delete(askId); waiting.resolve(option); return s; }
    if (msg.ask.kind === "apply") {
      msg.ask.answer = option;
      const sc = this.scratches.get(s.id);
      if (!sc) { s.messages.push({ role: "system", text: "That scratch copy is gone (the app restarted). Its work is on its cw/agent- branch.", at: new Date().toISOString() }); this.changed(s.id); return s; }
      if (s.status === "running") throw new HttpError(409, "the agent is still working; wait for it to finish");
      let note: string;
      try {
        if (option === "apply") {
          const { files } = applyToProject(sc);
          note = `Applied ${files.length} file(s) to ${this.project(s.projectId).name}: ${files.slice(0, 8).join(", ")}${files.length > 8 ? ", …" : ""}. Nothing was committed; review with git diff.`;
        } else {
          note = `Not applied. The work is kept on branch ${sc.branch}.`;
        }
        closeScratch(sc, "agent work");
      } catch (e) {
        msg.ask.answer = undefined;
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
      this.scratches.delete(s.id);
      this.agentHistory.delete(s.id);
      s.messages.push({ role: "system", text: note, at: new Date().toISOString() });
      this.changed(s.id);
      return s;
    }
    msg.ask.answer = "expired";
    this.changed(s.id);
    throw new HttpError(410, "this question expired (the app restarted or the turn was stopped)");
  }

  private async sendAgent(s: SessionRecord, text: string): Promise<TurnRecord> {
    const project = this.project(s.projectId);
    const ext = s.external!;
    const agent = this.opts.agent!;
    const model = await agent.model(ext.model);
    if (!model) throw new HttpError(400, `${ext.label} can't run as an agent right now (check the OpenRouter key).`);
    if (s.title === "New session") s.title = text.trim().slice(0, 60);
    const at = () => new Date().toISOString();
    const sys = (t: string) => { s.messages.push({ role: "system", text: t, at: at() }); this.changed(s.id); };
    const usdS = (n: number) => `$${n < 0.1 ? n.toFixed(3) : n.toFixed(2)}`;
    s.status = "running";
    s.messages.push({ role: "user", text, at: at() });
    s.seenUpTo = s.messages.length;
    const progress = (phase: string, detail = "") => { s.progress = { phase, detail, since: at() }; this.emit("progress", { sessionId: s.id, ...s.progress }); };
    progress("thinking");
    this.changed(s.id);
    const abort = new AbortController();
    this.externalAbort.set(s.id, abort);
    let cost = 0;
    let agentTokens: TurnTokens | undefined;
    let ok = true;
    let taskType: TaskType | undefined;
    try {
      // Start check (docs/agent-harness.md §3).
      const recent = s.messages.filter((m) => m.role === "user").slice(-4, -1).map((m) => m.text.slice(0, 200));
      const plan = await planStart(text, { maxTier: project.policy.maxTier, claudePaid: this.opts.claudePaid?.() ?? false, side: project.policy.smartAuto ? this.side : null, recent });
      taskType = plan.assessment.taskType;
      cost += plan.assessment.costUSD;
      sys(`Start check: ${plan.line} You picked ${ext.label}.`);
      if (plan.floor !== null && (ratedTier(MODEL_RATINGS, ext.model, taskType) ?? -1) < plan.floor && !s.router.floorOverride) {
        sys(`Not run: ${taskType} work stays on ${MODELS[plan.floor].label} or above, and ${ext.label} isn't rated for it. Pick Auto to have Claude do it, or lift the floor for this session (logged).`);
        ok = false;
        return this.finishAgentTurn(s, ext, cost, ok, taskType);
      }
      let sc = this.scratches.get(s.id);
      if (!sc) {
        const created = createScratch(project.path, `${s.id.slice(0, 8)}-${Date.now().toString(36)}`.replace(/[^A-Za-z0-9_-]/g, ""));
        sc = created;
        this.scratches.set(s.id, sc);
        sys(`Working in a scratch copy on branch ${sc.branch}${created.snapshot ? ", including your uncommitted changes" : ""}. Your folder changes only when you press Apply.`);
      }
      // The reply bubble appears with the model's first step, so it sits after any question cards before it.
      const reply: ChatMessage = { role: "assistant", text: "", at: at(), model: ext.label, steps: [] };
      const shown = () => { if (!s.messages.includes(reply)) { reply.at = at(); s.messages.push(reply); } return reply; };
      const tools = new ToolBox(sc.dir, async (req) => {
        const a = await this.askUser(s, "command", `${ext.label} wants to run: ${req.command}`, [
          { id: "allow", label: "Allow once" }, { id: "allow-session", label: "Allow in this chat" }, { id: "deny", label: "Don't allow" }]);
        progress("tool", req.command);
        return a === "allow" || a === "allow-session" ? a : "deny";
      });
      const result = await runAgent({
        sessionId: s.id, task: text, model, tools, guard: agent.guard, signal: abort.signal,
        ...(this.agentHistory.has(s.id) ? { history: this.agentHistory.get(s.id)! } : {}),
        estimate: (m) => estimateTaskUSD(m.price, plan.assessment.taskType),
        checkpoint: loopCheckpoint({ plan, maxTier: project.policy.maxTier, userPicked: true }),
        approve: async (r) => {
          const suggest = Math.min(r.headroomUSD + r.spentUSD, Math.max(r.spentUSD + r.nextCallUSD, r.estimate?.high ?? 0.25, r.approvedUSD * 2));
          const why = r.kind === "start" ? `${r.model.label} uses paid OpenRouter credits.` : r.kind === "switch" ? `A checkpoint moved this task to ${r.model.label}, which is paid.` : "The approved amount is used up.";
          const est = r.estimate ? ` Estimate for this task ${usdS(r.estimate.low)}–${usdS(r.estimate.high)}.` : " Price unknown.";
          const a = await this.askUser(s, "spend", `${why}${est} Spent ${usdS(r.spentUSD)} in this chat, ${usdS(agent.guard.spentToday())} of ${usdS(agent.guard.caps.perDayUSD)} today.`, [
            { id: "approve", label: `Approve up to ${usdS(suggest)}` }, { id: "no", label: "Don't spend" }]);
          progress("thinking");
          return a === "approve" ? suggest : null;
        },
        onEvent: (e) => {
          if (e.type === "text") { shown().text = e.text; this.emit("delta", { sessionId: s.id, text: "" }); }
          if (e.type === "tool") {
            let args: Record<string, unknown> = {};
            try { args = JSON.parse(e.args) as Record<string, unknown>; } catch { /* shown by name only */ }
            const step = describeAgentTool(e.name, args);
            if (step) { shown().steps!.push(step); this.emit("step", { sessionId: s.id, text: step }); progress("tool", step); }
          }
          if (e.type === "cost") { shown().costUSD = (reply.costUSD ?? 0) + e.costUSD; this.checkAlerts(s); }
          if (e.type === "checkpoint") sys(`Checkpoint (${e.reason}): ${e.why}.`);
          this.changed(s.id);
        },
      });
      this.agentHistory.set(s.id, result.messages);
      cost += result.costUSD;
      // Token counts let the Costs tab compare this turn with the top model; a Claude handoff adds cost without them.
      if (result.status !== "handoff") agentTokens = result.tokens;
      if (result.steps > 0 || result.summary) shown().text = result.summary || reply.text || "(no reply)";
      ok = result.status === "done" || result.status === "answered" || result.status === "handoff";
      if (result.status === "handoff" && result.handoff) cost += await this.claudeInScratch(s, sc, result.handoff, handoffBrief(text, result.messages, ext.label, result.handoff.reason));
      let stat = "";
      try { stat = scratchStat(sc); } catch (e) { sys(`Couldn't list the changes: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`); }
      if (stat && !abort.signal.aborted) {
        const lines = stat.split("\n");
        s.messages.push({ role: "system", at: at(), text: `Changes in the scratch copy (not in your folder yet):\n${lines.slice(-12).join("\n")}`,
          ask: { id: randomUUID(), kind: "apply", options: [{ id: "apply", label: `Apply to ${project.name}` }, { id: "keep", label: "Keep on branch only" }] } });
      }
    } catch (e) {
      ok = false;
      if (!abort.signal.aborted) sys(`${ext.label} stopped: ${(e instanceof Error ? e.message : String(e)).slice(0, 400)}`);
    } finally {
      this.externalAbort.delete(s.id);
    }
    return this.finishAgentTurn(s, ext, cost, ok, taskType, agentTokens);
  }

  private finishAgentTurn(s: SessionRecord, ext: NonNullable<SessionRecord["external"]>, cost: number, ok: boolean, taskType?: TaskType, tokens: TurnTokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }): TurnRecord {
    const allIn = tokens.input + tokens.cacheRead + tokens.cacheWrite;
    const rec: TurnRecord = {
      at: new Date().toISOString(), tier: s.router.tier, effort: s.router.effort, reason: `agent: ${ext.label}`, switched: false,
      direction: "none", handoff: null, tokens,
      costUSD: cost, cacheHit: allIn > 0 ? tokens.cacheRead / allIn : 0, ok, auto: false, externalModel: ext.model, ...(taskType ? { taskType } : {}),
    };
    s.turns.push(rec);
    s.costUSD += cost;
    this.checkAlerts(s);
    if (s.status === "running") s.status = "idle";
    s.progress = null;
    s.lastReason = rec.reason;
    this.changed(s.id);
    return rec;
  }

  /** A checkpoint handed the task to Claude: it continues in the same scratch copy; commands ask first. */
  private async claudeInScratch(s: SessionRecord, sc: Scratch, h: { tier: Tier; effort: Effort; reason: string }, brief: string): Promise<number> {
    const paid = this.opts.claudePaid?.() ?? false;
    if (paid) {
      const a = await this.askUser(s, "spend", `Hand this task to ${MODELS[h.tier].label}? This app's Claude is billed to an API key.`, [{ id: "approve", label: `Hand to ${MODELS[h.tier].label}` }, { id: "no", label: "Stop here" }]);
      if (a !== "approve") return 0;
    }
    const reply: ChatMessage = { role: "assistant", text: "", at: new Date().toISOString(), tier: h.tier, effort: h.effort, steps: [] };
    s.messages.push(reply);
    this.changed(s.id);
    const ws = new WrappedSession({
      cwd: sc.dir, tier: h.tier, effort: h.effort, permissionMode: "acceptEdits", ...(this.queryFn ? { queryFn: this.queryFn } : {}),
      extra: {
        persistSession: false,
        canUseTool: async (name, input) => {
          // Edits inside the copy are fine (acceptEdits); anything else asks, and nothing outside the copy.
          const path = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : null;
          if (path) { try { insideRoot(sc.dir, path); } catch { return { behavior: "deny", message: "Only files in this scratch copy can be used." }; } }
          if (["Read", "Glob", "Grep", "LS"].includes(name)) return { behavior: "allow", updatedInput: input };
          const what = name === "Bash" ? String(input.command ?? "") : `${name} ${JSON.stringify(input).slice(0, 160)}`;
          const a = await this.askUser(s, "command", `${MODELS[h.tier].label} wants to run: ${what}`, [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Don't allow" }]);
          return a === "allow" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "The user said no." };
        },
      },
    });
    ws.on("event", (e: { type: string; message?: SdkLike }) => {
      const m = e.type === "message" ? e.message : undefined;
      if (m) this.notePlan(m);
      if (m?.type !== "assistant" || m.parent_tool_use_id) return;
      for (const b of m.message?.content ?? []) {
        if (b.type === "text" && b.text) reply.text += b.text;
        if (b.type === "tool_use") { const step = describeTool(b.name ?? "tool", b.input ?? {}, sc.dir); reply.steps!.push(step); this.emit("step", { sessionId: s.id, text: step }); }
      }
      this.changed(s.id);
    });
    try {
      const end = await ws.send(brief);
      reply.costUSD = end.costUSD;
      if (!reply.text) reply.text = end.ok ? "(done)" : end.text;
      return end.costUSD;
    } finally {
      await ws.close().catch(() => undefined);
    }
  }

  /** You moved a session off Auto's pick: remember it for that kind of work in this project. */
  private learnFromManual(s: SessionRecord, chosen: Tier, kind: LearnEvent["kind"]): void {
    const last = s.turns[s.turns.length - 1];
    if (!last?.taskType || last.tier === chosen || s.parentId) return;
    if (chosen > last.tier) this.recordOutcome(this.project(s.projectId), last, false); // you wanted a bigger model for it
    if (!last.auto) return;
    this.learn(this.project(s.projectId), { taskType: last.taskType, auto: last.tier, chosen, kind });
  }

  /** Record how a Claude turn went, once. Other models and agent turns are left out. */
  private recordOutcome(p: Project, t: Pick<TurnRecord, "tier" | "taskType"> & { outcome?: TurnRecord["outcome"]; externalModel?: string }, passed: boolean): void {
    if (!t.taskType || t.externalModel || t.outcome) return;
    if ("ok" in t) t.outcome = passed ? "pass" : "fail";
    p.outcomes = addOutcome(p.outcomes, { at: new Date().toISOString(), taskType: t.taskType, tier: t.tier, passed });
    this.save();
  }

  private learn(p: Project, e: Omit<LearnEvent, "at">): void {
    p.learned = addEvent(p.learned, { ...e, at: new Date().toISOString() });
    this.save();
  }

  /** What Auto has learned in this project, for the Settings panel. */
  learning(projectId: string): { corrections: number; adjustments: string[]; outcomes: number; results: string[] } {
    const p = this.project(projectId);
    return { corrections: p.learned?.events.length ?? 0, adjustments: describeLearning(p.learned), outcomes: p.outcomes?.events.length ?? 0, results: describeOutcomes(p.outcomes) };
  }

  /** Forget what Auto learned in this project. */
  resetLearning(projectId: string): Project {
    const p = this.project(projectId);
    p.learned = { events: [] };
    p.outcomes = { events: [] };
    this.changed();
    return p;
  }

  overrideFloor(sessionId: string, on: boolean): SessionRecord {
    const s = this.session(sessionId);
    s.router.floorOverride = on;
    s.floorOverrideAt = on ? new Date().toISOString() : null;
    const msg = on ? "Security/schema floor lifted for this session by user. This is logged." : "Security/schema floor restored.";
    s.messages.push({ role: "system", text: msg, at: new Date().toISOString() });
    console.warn(`[audit] ${new Date().toISOString()} session ${s.id}: ${msg}`);
    this.changed(s.id);
    return s;
  }

  /** Handoff sub-session (design §5.3): run one task on another model; post the result back. */
  async handoff(sessionId: string, tier: Tier, task: string): Promise<SessionRecord> {
    const parent = this.session(sessionId);
    const floor = parent.router.floorOverride ? null : parent.router.floor;
    if (floor !== null && tier < floor) throw new HttpError(409, `sub-sessions can't go below the ${MODELS[floor].label} floor of this session`);
    const child = this.createSession(parent.projectId, { title: `↳ ${task.slice(0, 50)}`, pin: tier, parentId: parent.id });
    child.router.floor = parent.router.floor;
    parent.messages.push({ role: "system", text: `Started sub-session on ${MODELS[tier].label}: ${task}`, at: new Date().toISOString() });
    this.changed(parent.id);
    void this.send(child.id, task)
      .then(() => {
        const last = [...child.messages].reverse().find((m) => m.role === "assistant");
        parent.messages.push({ role: "system", text: `Sub-session result (${MODELS[tier].label}, $${child.costUSD.toFixed(4)}):\n${last?.text ?? "(no text)"}`, at: new Date().toISOString() });
        this.changed(parent.id);
      })
      .catch((e: unknown) => {
        parent.messages.push({ role: "system", text: `Sub-session failed: ${e instanceof Error ? e.message : String(e)}`, at: new Date().toISOString() });
        this.changed(parent.id);
      });
    return child;
  }

  // ---------- PC sync and read state ----------

  /** The PC's latest session list (from `cw sync`). */
  synced(): SyncSnapshot | null {
    return this.syncedSnapshot;
  }
  setSynced(snap: SyncSnapshot): void {
    this.syncedSnapshot = snap;
    this.save();
  }

  /** Does this session need the user? A finished reply they haven't seen, or a stop/error notice. */
  attention(s: SessionRecord): Attention {
    if (s.status === "running" || s.compare) return null; // a comparison is watched in its own panel
    const seen = Math.min(s.seenUpTo ?? 0, s.messages.length);
    for (let i = s.messages.length - 1; i >= seen; i--) {
      const m = s.messages[i]!;
      if (m.role === "user") return null;
      if (m.role === "assistant" && (m.text.trim() || m.steps?.length)) return { kind: "reply", at: s.turns[s.turns.length - 1]?.at ?? m.at, preview: preview(m.text) };
    }
    const last = s.messages[s.messages.length - 1];
    if (s.status === "stopped" && last?.role === "system" && s.messages.length - 1 >= seen) return { kind: "stopped", at: last.at, preview: preview(last.text) };
    return null;
  }

  /** Mark everything in the session as seen (opened it in Chat or Sessions). */
  markSeen(sessionId: string): SessionRecord {
    const s = this.session(sessionId);
    if (s.seenUpTo !== s.messages.length) {
      s.seenUpTo = s.messages.length;
      this.changed(s.id);
    }
    return s;
  }


  // ---------- spend ----------

  spend(): { byProject: Record<string, { total: number; sessions: number; turns: number; byModel: Record<string, number> }>; total: number } {
    const byProject: Record<string, { total: number; sessions: number; turns: number; byModel: Record<string, number> }> = {};
    let total = 0;
    for (const s of this.sessions.values()) {
      const p = (byProject[s.projectId] ??= { total: 0, sessions: 0, turns: 0, byModel: {} });
      p.sessions += 1;
      for (const t of s.turns) {
        p.total += t.costUSD;
        p.turns += 1;
        const label = t.externalModel ?? MODELS[t.tier].label;
        p.byModel[label] = (p.byModel[label] ?? 0) + t.costUSD;
        total += t.costUSD;
      }
    }
    return { byProject, total };
  }

  /** Cost dashboard (src/costs.ts). `claudeBilled`: false when Claude runs on the plan sign-in, so its costs are list-price value, not charges. */
  costs(tzOffsetMin = 0, days = 30): CostReport & { claudeBilled: boolean } {
    return { ...costReport([...this.sessions.values()], { tzOffsetMin, days }), claudeBilled: this.opts.claudePaid?.() ?? false };
  }

  // ---------- spend alerts (src/alerts.ts) ----------

  /** How much of each cap that applies to this session (or to everything) is used. */
  private capUses(s?: SessionRecord): CapUse[] {
    const uses: CapUse[] = [];
    const month = new Date().toISOString().slice(0, 7);
    const guard = this.opts.agent?.guard;
    if (guard) {
      const d = new Date();
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      uses.push({ scope: "day", id: "all", period: day, spentUSD: guard.spentToday(), capUSD: guard.caps.perDayUSD, label: "today's paid-model spend" });
      const chats = s ? [s] : [...this.sessions.values()];
      for (const c of chats) {
        if (!c.external?.agent) continue;
        const spent = guard.spentInSession(c.id);
        if (spent > 0) uses.push({ scope: "chat", id: c.id, period: "chat", spentUSD: spent, capUSD: guard.caps.perSessionUSD, label: s ? "this chat" : `"${c.title}"` });
      }
    }
    const projects = s ? [this.project(s.projectId)] : [...this.projects.values()];
    for (const p of projects) {
      if (p.policy.budgetUSD > 0) uses.push({ scope: "project", id: p.id, period: month, spentUSD: this.monthSpend(p.id), capUSD: p.policy.budgetUSD, label: `${p.name} this month` });
    }
    const caps = this.ui.caps;
    const after = caps.onHit === "cheaper" ? "Auto stays on Haiku until it resets or you raise the cap." : "New messages pause until it resets or you raise the cap.";
    if (caps.dailyUSD > 0) uses.push({ scope: "daily", id: "all", period: serverDay(), spentUSD: this.daySpend(), capUSD: caps.dailyUSD, label: "today's spend", after });
    if (caps.sessionUSD > 0) {
      for (const c of s ? [s] : [...this.sessions.values()]) {
        const spent = c.turns.reduce((x, t) => x + t.costUSD, 0);
        if (spent > 0) uses.push({ scope: "session", id: c.id, period: "chat", spentUSD: spent, capUSD: caps.sessionUSD, label: s ? "this chat" : `"${c.title}"`, after });
      }
    }
    const h = this.opts.hosted;
    if (h && h.monthlyBudgetUSD > 0) uses.push({ scope: "hosted", id: "all", period: month, spentUSD: this.monthSpend(), capUSD: h.monthlyBudgetUSD, label: "the dashboard this month" });
    return uses;
  }

  /** Alerts in effect right now, for the Costs tab. */
  alerts(): Alert[] {
    return currentAlerts(this.capUses()).sort((a, b) => b.fraction - a.fraction);
  }

  /** After spending in a session: say so in its chat the first time a cap passes 80% or 100%. */
  private checkAlerts(s: SessionRecord): void {
    const { fresh, fired } = newAlerts(this.capUses(s), this.alertsFired);
    if (!fresh.length) return;
    this.alertsFired = fired;
    for (const a of fresh) {
      s.messages.push({ role: "system", text: a.text, at: new Date().toISOString() });
      this.emit("alert", { sessionId: s.id, projectId: s.projectId, level: a.level, scope: a.scope, text: a.text });
    }
    this.changed(s.id);
  }

  /** USD spent in the current calendar month (UTC), for one project or all. */
  monthSpend(projectId?: string): number {
    const month = new Date().toISOString().slice(0, 7);
    let total = 0;
    for (const s of this.sessions.values()) {
      if (projectId && s.projectId !== projectId) continue;
      for (const t of s.turns) if (t.at.startsWith(month)) total += t.costUSD;
    }
    return total;
  }

  async closeAll(): Promise<void> {
    for (const [id, a] of this.asks) { this.asks.delete(id); a.resolve("expired"); }
    for (const [sid, sc] of this.scratches) { try { closeScratch(sc, "agent work (app closed)"); } catch { /* left for git worktree prune */ } this.scratches.delete(sid); }
    if (this.saveTimer) this.flush();
    await Promise.all([...this.live.values()].map((w) => w.close().catch(() => undefined)));
    this.live.clear();
  }

  // ---------- internals ----------

  /**
   * Checkpoint inside a running Claude turn (docs/agent-harness.md §3): on an escalation signal,
   * re-run route() and move the rest of the turn up a tier. Never on a pin, never past the project's
   * highest-auto cap (a floor can exceed it), and not on an API key, where it would spend money
   * without asking: there it only suggests.
   */
  private async midTurnCheckpoint(s: SessionRecord, ws: WrappedSession, c: Classification, why: string): Promise<void> {
    const r = s.router;
    const project = this.project(s.projectId);
    const sys = (text: string) => { s.messages.push({ role: "system", text, at: new Date().toISOString() }); this.changed(s.id); };
    if (r.pinned !== null || s.status !== "running") return;
    const target = Math.min(3, Math.max(c.tier, ws.tier + 1)) as Tier;
    const d = route({ ...r, tier: ws.tier, escalationSignal: true, atBoundary: false }, { ...c, tier: target }, this.routerConfig(s.projectId));
    if (!d.switched || d.direction !== "up") return;
    const floor = r.floorOverride ? null : r.floor;
    const tier = d.tier > project.policy.maxTier && (floor === null || floor <= project.policy.maxTier) ? project.policy.maxTier : d.tier;
    if (tier <= ws.tier) return;
    if (this.cheaperTurn.has(s.id)) { sys(`Checkpoint: ${why}. ${MODELS[tier].label} might do better, but a spend cap is reached (cheaper mode), so it stays on ${MODELS[ws.tier].label}.`); return; }
    if (this.opts.claudePaid?.()) { sys(`Checkpoint: ${why}. ${MODELS[tier].label} might do better, but this session is billed to an API key, so it stays on ${MODELS[ws.tier].label}. Switch it yourself if you want.`); return; }
    const from = ws.tier;
    await ws.setTier(tier, `checkpoint: ${why}`);
    r.tier = tier;
    r.turnsSinceSwitch = 0;
    s.lastReason = `checkpoint: ${why}`;
    // The reply being written now continues on the new model: show that on it straight away.
    const live = [...s.messages].reverse().find((m) => m.role === "assistant");
    if (live) live.tier = tier;
    s.messages.push({ role: "system", text: `Checkpoint: ${why}. Moved the rest of this turn up to ${MODELS[tier].label}.`, at: new Date().toISOString(),
      switch: { from, to: tier, fromEffort: r.effort, toEffort: r.effort, by: "check", why: shortWhy({ reason: s.lastReason }) } });
    this.changed(s.id);
  }

  /** Keep the latest plan usage window from a Claude Code message; tell the UI when it changed. */
  private notePlan(m: unknown): void {
    const w = parseRateLimitEvent(m);
    if (!w) return;
    const old = this.plan.windows[w.kind];
    this.plan = applyWindow(this.plan, w);
    if (!old || old.status !== w.status || old.pct !== w.pct || old.resetsAt !== w.resetsAt) this.emit("plan", this.planStatus());
  }

  private planForTurn(): TurnPlan | undefined {
    return turnPlan(this.plan);
  }

  /** Plan usage for the UI chip; null when Claude hasn't reported any (API key, demo, not used yet). */
  planStatus(): { tightest: PlanWindow; windows: PlanWindow[] } | null {
    return planStatus(this.plan);
  }

  private spawn(s: SessionRecord, tier: Tier, effort: Effort, o: { fresh?: boolean } = {}): WrappedSession {
    const p = this.project(s.projectId);
    // Resume our own conversation after a restart; fork an imported Claude Code session.
    const resumeFrom = o.fresh ? undefined : s.claudeSessionId
      ? { sessionId: s.claudeSessionId, fork: false }
      : s.importedFrom
        ? { sessionId: s.importedFrom, fork: true }
        : undefined;
    const ws = new WrappedSession({ cwd: p.path || process.cwd(), tier, effort, compactWindow: this.compactFor(s), ...(this.queryFn ? { queryFn: this.queryFn } : {}) }, resumeFrom);
    this.live.set(s.id, ws);
    return ws;
  }

  /** Claude Code's auto-compact window for this session: the project's setting, off under a security/schema floor. */
  private compactFor(s: SessionRecord): number | null {
    const floor = s.router.floorOverride ? null : s.router.floor;
    return compactWindow(this.project(s.projectId).policy, floor !== null);
  }

  private async replace(s: SessionRecord, ws: WrappedSession, tier: Tier, mode: HandoffMode, reason: string): Promise<WrappedSession> {
    const next = await ws.forceStopAndSwitch(tier, mode, reason);
    this.live.set(s.id, next);
    return next;
  }
}

/** The parts of SDK messages the manager reads. */
interface SdkLike {
  type: string;
  subtype?: string;
  parent_tool_use_id?: string | null;
  message?: { usage?: RequestUsage; content?: { type: string; id?: string; text?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; is_error?: boolean }[] };
  event?: { type: string; delta?: { type: string; text?: string }; content_block?: { type: string; name?: string } };
}

function isGitRepo(p: string): boolean {
  if (!isDir(p)) return false;
  for (let d = resolve(p); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return true;
    if (dirname(d) === d) return false;
  }
}

/** One line per agent tool call for the chat's steps list. Reads stay quiet in bulk. */
export function describeAgentTool(name: string, a: Record<string, unknown>): string | null {
  const p = typeof a.path === "string" ? a.path : "";
  switch (name) {
    case "read_file": return `Read ${p}`;
    case "list_files": return `Listed ${p || "."}`;
    case "search": return `Searched for ${String(a.pattern ?? "").slice(0, 60)}`;
    case "edit_file": return `Edited ${p}`;
    case "write_file": return `Wrote ${p}`;
    case "run": return `Ran ${String(a.command ?? "").slice(0, 100)}`;
    default: return null;
  }
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

/** Turn a Claude Code failure into one line saying what happened and what to do. */
export function explainFailure(error: string, folder: string): string {
  const e = error.trim() || "unknown error";
  let hint = "Click \"Test connection\" at the top to check the setup, then send again.";
  if (/working directory|ENOENT|no such file or directory/i.test(e) && folder && !isDir(folder)) hint = `The project folder ${folder} doesn't exist any more (moved or renamed?). Update "Working folder" under Project settings on the left, then send again.`;
  else if (/failed to launch|native binary|not installed/i.test(e)) hint = "Claude Code couldn't start. In PowerShell, in the claudeWrapper folder, run npm install, then restart the app.";
  else if (/usage limit|rate limit|429/i.test(e)) hint = "You've hit a Claude usage limit. Wait a bit, or use a smaller model, and send again.";
  else if (/overloaded|529|ECONNRESET|ETIMEDOUT|network|fetch failed/i.test(e)) hint = "Claude or the network is having trouble. Send again in a minute.";
  return `Claude didn't answer: ${e.slice(0, 400)}. ${hint}`;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function sanitizePolicy(p: Policy): Policy {
  const num = (v: unknown, lo: number, hi: number, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
  };
  return {
    margin: num(p.margin, 0, 10, DEFAULT_POLICY.margin),
    minTurnsBetweenSwitches: Math.round(num(p.minTurnsBetweenSwitches, 0, 50, DEFAULT_POLICY.minTurnsBetweenSwitches)),
    maxTier: Math.round(num(p.maxTier, 0, 3, 3)) as Tier,
    budgetUSD: num(p.budgetUSD, 0, 1e6, 0),
    turnCapUSD: num(p.turnCapUSD, 0, 1e6, 0),
    smartAuto: p.smartAuto !== false,
    trimContext: p.trimContext !== false,
    trimAtTokens: Math.round(num(p.trimAtTokens, MIN_COMPACT_WINDOW, 1_000_000, DEFAULT_TRIM_AT)),
  };
}

/** One short line for a tool call, like Claude's own UI shows: "Read src/app.ts", "Ran npm test". */
export function describeTool(name: string, input: Record<string, unknown>, cwd = ""): string {
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const rel = (p: string) => {
    const base = cwd.replace(/[\\/]+$/, "");
    return base && p.startsWith(base + "/") ? p.slice(base.length + 1) : p;
  };
  const cut = (t: string, n = 80) => { const one = t.split("\n")[0]!.trim(); return one.length > n ? `${one.slice(0, n - 1)}…` : one; };
  switch (name) {
    case "Read": return `Read ${rel(str("file_path"))}`;
    case "Write": return `Wrote ${rel(str("file_path"))}`;
    case "Edit": case "MultiEdit": return `Edited ${rel(str("file_path"))}`;
    case "NotebookEdit": return `Edited ${rel(str("notebook_path"))}`;
    case "Bash": return `Ran ${cut(str("command"))}`;
    case "Grep": return `Searched for "${cut(str("pattern"), 60)}"`;
    case "Glob": return `Listed files matching ${cut(str("pattern"), 60)}`;
    case "LS": return `Listed ${rel(str("path"))}`;
    case "WebFetch": return `Opened ${cut(str("url"))}`;
    case "WebSearch": return `Searched the web for "${cut(str("query"), 60)}"`;
    case "TodoWrite": return "Updated its to-do list";
    case "Task": case "Agent": return `Started a helper: ${cut(str("description") || str("prompt"), 60)}`;
    default: return `Used ${name}`;
  }
}

function preview(text: string, max = 220): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function lastActivity(s: SessionRecord): string {
  return s.messages[s.messages.length - 1]?.at ?? s.createdAt;
}

/** The chat so far, as text for a comparison prompt: the last 8 messages, each cut to 1,500 characters. */
export function compareContext(messages: ChatMessage[]): string {
  const recent = messages.filter((m) => (m.role === "user" || m.role === "assistant") && m.text.trim()).slice(-8);
  if (!recent.length) return "";
  const lines = recent.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text.length > 1500 ? `${m.text.slice(0, 1500)}…` : m.text}`);
  return `Earlier in this conversation:\n${lines.join("\n\n")}`;
}

/** Claude's next message, prefixed with what was said to other models since its last turn. */
export function otherModelsNote(missed: ChatMessage[], text: string, maxChars = 12_000): string {
  const lines = missed
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => `${m.role === "user" ? "User" : m.model ?? "Assistant"}: ${m.text}`);
  if (!lines.length) return text;
  let body = lines.join("\n\n");
  if (body.length > maxChars) body = `…${body.slice(-maxChars)}`;
  return `<other-models>\nWhile you were away, the user chatted with other models in this conversation:\n\n${body}\n</other-models>\n\n${text}`;
}

/**
 * Shown once when a hosted session's repo has to be cloned again: the container's disk is wiped
 * whenever the container stops (it slept, a new version was deployed, or it stopped responding).
 */
export function recloneNote(repo: string, sessionId: string, reason: string | null): string {
  const why = reason?.trim() ? reason.trim() : "the dashboard restarted since your last message";
  return `Getting ${repo} ready again: ${why}, and a restart clears the dashboard's copy of the repo. This usually takes a few seconds. Earlier changes from this chat are on its ${workBranch(sessionId)} branch on GitHub and carry on from there.`;
}
