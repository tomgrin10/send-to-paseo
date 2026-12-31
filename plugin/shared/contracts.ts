import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Wire contract for the local bridge, shared by the HTTP endpoints and the
 * Paseo surface. `CONTRACT.md` at the repository root is frozen; these schemas
 * are its executable form, so change both or neither.
 */

/** Advertised in `GET /v1/ping`. Keep in step with `package.json`. */
export const PLUGIN_NAME = "send-to-paseo";
export const PLUGIN_VERSION = "3.0.0-beta.0";
/** Bumped only for an incompatible bridge API; the paths stay `/v1`. */
export const CONTRACT_VERSION = 1;

export const DEFAULT_PORT = 7788;
/** 64 KiB, per CONTRACT.md. */
export const MAX_BODY_BYTES = 64 * 1024;
/**
 * Raised from 30: the extension re-pings before every resolve and send for its
 * `contract`-mismatch gate, deliberately uncached, which costs 4 requests per
 * completed send. `GET /v1/ping` stays counted rather than exempt — the limit is
 * defence-in-depth on an endpoint that is already loopback-only and token-gated,
 * so keeping the total bounded matters more than carving out one path.
 */
export const RATE_LIMIT_MAX = 60;
export const RATE_LIMIT_WINDOW_MS = 10_000;
export const MAX_PROMPT_CHARS = 16_000;
/** `PR #942 · ` plus this many characters of the user's first line. */
export const MAX_TITLE_SUMMARY_CHARS = 60;

export const LABEL_PR = "send-to-paseo/pr";
export const LABEL_ORIGIN = "send-to-paseo/origin";

export const AgentDispatchSchema = z.enum(["new", "main"]);
export type AgentDispatch = z.infer<typeof AgentDispatchSchema>;

/**
 * A user-declared HTTPS origin that fronts the loopback bridge.
 *
 * Keeping this as an origin (rather than an arbitrary URL) makes the matching
 * rule unambiguous and prevents credentials, paths, queries, or fragments from
 * being smuggled into what is ultimately a Host-header allowlist.
 */
export function externalBridgeUrlProblem(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return "Enter a complete HTTPS URL, for example https://devbox.example.ts.net.";
  }
  if (parsed.protocol !== "https:") return "Remote bridge URLs must use HTTPS.";
  if (parsed.username !== "" || parsed.password !== "") {
    return "Credentials are not allowed in the URL.";
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    return "Enter only the origin, without a path, query, or fragment.";
  }
  return null;
}

export function normalizeExternalBridgeUrl(value: string): string {
  const problem = externalBridgeUrlProblem(value);
  if (problem !== null) throw new Error(problem);
  return new URL(value.trim()).origin;
}

/** Exact Host-header authorities corresponding to one declared HTTPS origin. */
export function externalBridgeHostAuthorities(value: string | null): string[] {
  if (value === null) return [];
  const parsed = new URL(normalizeExternalBridgeUrl(value));
  const host = parsed.host.toLowerCase();
  // Some proxies preserve an explicit default port in Host even though URL.host
  // canonicalizes it away. These are the same HTTPS authority, not a wildcard.
  return parsed.port === "" ? [host, `${parsed.hostname.toLowerCase()}:443`] : [host];
}

export const ExternalBridgeUrlSchema = z
  .string()
  .trim()
  .superRefine((value, context) => {
    const problem = externalBridgeUrlProblem(value);
    if (problem !== null) context.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  })
  .transform((value) => new URL(value).origin);

// ---------------------------------------------------------------------------
// HTTP request payloads
// ---------------------------------------------------------------------------

/** GitHub is the only forge in v1; the field exists so adding one is additive. */
export const ForgeSchema = z.literal("github");
export type Forge = z.infer<typeof ForgeSchema>;

/** Conservative on purpose: these become `gh` argv and a project id. */
const OwnerRepoSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/, "must be a GitHub owner/repo segment");

export const PrRefSchema = z.object({
  forge: ForgeSchema,
  owner: OwnerRepoSchema,
  repo: OwnerRepoSchema,
  number: z.number().int().positive().max(10_000_000),
});
export type PrRef = z.infer<typeof PrRefSchema>;

export const ResolveRequestSchema = PrRefSchema.extend({
  /** Sibling PRs in the Graphite stack, excluding this one. Best-effort. */
  stackPrNumbers: z.array(z.number().int().positive().max(10_000_000)).max(64).optional(),
  /**
   * Additive. Ask for the Follow-up view of this PR (`followUp` on the answer).
   * The extension sets it only while "Use Graphite with Follow Up" is on, so
   * turning that off stops the lookup instead of hiding its result.
   */
  followUp: z.boolean().optional(),
});
export type ResolveRequest = z.infer<typeof ResolveRequestSchema>;

export const SendTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("existing"),
    workspaceId: z.string().min(1).max(400),
    /** Optional additional-machine route. Missing (and `local`) means this machine. */
    routeId: z.string().min(1).max(200).optional(),
  }),
  z.object({ kind: z.literal("create"), routeId: z.string().min(1).max(200).optional() }),
]);
export type SendTarget = z.infer<typeof SendTargetSchema>;

export const SendRequestSchema = PrRefSchema.extend({
  /**
   * Length is checked after trimming so the 400 carries a useful sentence
   * rather than a raw Zod path.
   */
  prompt: z.string(),
  target: SendTargetSchema,
  /** Per-send override. Missing preserves the plugin's saved preference. */
  agentDispatch: AgentDispatchSchema.optional(),
  followUpAgentId: z.string().min(1).max(200).optional(),
  provider: z.string().min(1).max(200).optional(),
  /**
   * Permission mode for the new agent, e.g. `auto` or `bypassPermissions`.
   * Bounded exactly like `provider`. Mode ids are **per provider**, so this is
   * only meaningful together with the provider the send resolves to; the bridge
   * validates it against that provider's advertised modes and falls back rather
   * than failing the send.
   */
  modeId: z.string().min(1).max(200).optional(),
  pageUrl: z.string().max(2000).optional(),
});
export type SendRequest = z.infer<typeof SendRequestSchema>;

// ---------------------------------------------------------------------------
// HTTP response payloads
// ---------------------------------------------------------------------------

export interface ErrorBody {
  error: { code: string; message: string; hint?: string };
}

/** Every documented error code in CONTRACT.md, with its HTTP status. */
export const ERROR_STATUS = {
  unauthorized: 401,
  forbidden_origin: 403,
  forbidden_host: 403,
  bad_request: 400,
  payload_too_large: 413,
  rate_limited: 429,
  project_not_found: 404,
  pr_not_found: 404,
  forge_unauthenticated: 502,
  workspace_create_failed: 502,
  agent_create_failed: 502,
  daemon_unreachable: 503,
  internal: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

/**
 * A failure the bridge is willing to describe to the caller. Anything else
 * becomes `internal` with a generic message, so daemon internals and paths
 * never leak to a browser extension.
 */
export class BridgeError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly hint?: string;

  constructor(code: ErrorCode, message: string, hint?: string) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.status = ERROR_STATUS[code];
    if (hint !== undefined) this.hint = hint;
  }

  toBody(): ErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.hint === undefined ? {} : { hint: this.hint }),
      },
    };
  }
}

export interface PingResponse {
  capabilities?: { followUpRouting?: boolean };
  ok: true;
  name: string;
  version: string;
  contract: number;
  daemon: { reachable: boolean; version: string | null; serverId: string | null };
  /**
   * The machine this bridge runs on. Additive optional field (CONTRACT.md
   * "Additive fields"), so an older extension ignores it.
   *
   * `name` is `os.hostname()`, or `""` where the host has none. It exists so an
   * extension paired with several Paseo machines can label them by name instead
   * of by the interchangeable `127.0.0.1:<port>` each loopback tunnel presents.
   */
  machine: { name: string };
  /** True when *this* request carried a valid bearer token. */
  paired: boolean;
  /** Populated only for an authenticated ping; `[]` otherwise. */
  providers: ProviderOption[];
  /** Same rule as `providers`: authenticated only. Flat, provider-tagged. */
  modes: ModeOption[];
}

export interface PrPayload {
  number: number;
  title: string;
  headBranch: string;
  baseBranch: string;
  state: string;
  url: string;
}

export interface ProjectPayload {
  projectId: string;
  name: string;
  path: string;
}

export type CandidateReason = "exact" | "stack" | "project" | "create";

/**
 * State of the stack pull request a rank-2 candidate's branch belongs to.
 *
 * Three values, not GitHub's uppercase vocabulary, and `merged` is distinct
 * from `closed` because the two mean different things to a user looking at a
 * workspace: merged is history the stack has moved past, closed is work that
 * was abandoned.
 */
export type StackPrState = "open" | "merged" | "closed";

export interface ExistingCandidate {
  kind: "existing";
  workspaceId: string;
  label: string;
  branch: string | null;
  cwd: string;
  isolation: string;
  rank: 1 | 2 | 3;
  reason: "exact" | "stack" | "project";
  agentCount: number;
  /**
   * Present only on `reason: "stack"`, and only when the branch actually has a
   * pull request. A branch proved to be in the stack by local git ancestry may
   * have none at all, and inventing a number there would be a lie.
   */
  stackPrNumber?: number;
  /**
   * State of the stack PR whose head branch this workspace is on. Present only
   * alongside `stackPrNumber`, and omitted when it is `open`, which is the case
   * an older extension already assumed. Additive field, so it does not bump
   * `contract`.
   */
  stackPrState?: StackPrState;
  /**
   * Root agent the bridge would reuse when `agentDispatch` is `main`.
   * Additive: older extensions simply omit the preview and the send still works.
   */
  mainAgent?: {
    agentId: string;
    title: string;
    status: "error" | "initializing" | "idle" | "running" | "closed";
  };
  /** Explicit PR registration, independent of the workspace's root-agent heuristic. */
  followUpAgent?: { agentId: string; title: string; status: string };
}

export interface CreateCandidate {
  kind: "create";
  label: string;
  branch: string;
  rank: 4;
  reason: "create";
}

export type Candidate = ExistingCandidate | CreateCandidate;

export interface ProviderOption {
  id: string;
  label: string;
  isDefault: boolean;
}

/**
 * One selectable permission mode, flattened across providers exactly like
 * `providers[]`.
 *
 * Mode ids are **per provider** — `claude` has `plan`/`default`/`acceptEdits`/
 * `auto`/`bypassPermissions`, `codex` has `auto`/`auto-review`/`full-access` —
 * so every entry carries the provider it belongs to and a consumer must filter
 * by the provider it is actually going to send.
 */
export interface ModeOption {
  /** Bare provider id (`claude`), not the `provider/model` pair. */
  provider: string;
  id: string;
  label: string;
  /** True for this provider's own default mode, not for the whole list. */
  isDefault: boolean;
  /**
   * The mode runs without asking for permission (Claude's "Bypass", Codex's
   * "Full Access"). Present so a UI can mark it; deliberately NOT a reason to
   * hide it.
   */
  isUnattended?: boolean;
  /** Paseo's own visual tier: `safe`/`moderate`/`planning`/`dangerous`. */
  colorTier?: string;
}

export interface LocalResolveResponse {
  pr: PrPayload;
  project: ProjectPayload;
  candidates: Candidate[];
  defaultCandidateIndex: number;
  providers: ProviderOption[];
  /** Every mode of every ready provider, tagged with its provider. */
  modes: ModeOption[];
  /**
   * The mode a send would actually use right now for the provider flagged
   * `isDefault`, after the whole resolution chain (profile -> plugin setting ->
   * provider default). Null when nothing resolves and the field would be
   * omitted from `agents.create` entirely.
   */
  resolvedModeId: string | null;
  /**
   * Whether this machine creates a fresh agent or reuses its workspace root agent.
   * Additive: absent means the older `new` behavior.
   */
  agentDispatch?: AgentDispatch;
  /**
   * Additive. The Paseo workspaces Follow-up says own this PR, on THIS machine.
   * Present only when the request asked for it, Follow-up is installed and
   * answers, and the repository is one Follow-up tracks (the same scope it
   * advertises to the browser). Absent otherwise; never an error.
   */
  followUp?: FollowUpView;
  /**
   * Additive. Present (true) when the request asked for the Follow-up view and Follow-up could not
   * be asked in time: "couldn't check", which is not "none". `followUp`, when also present, then
   * holds only the registered owner from `follow.pr-owner`.
   */
  followUpUnreachable?: true;
}

/** One workspace that owns the PR, as the popover shows it. Titles, ids, status and one line: nothing else. */
export interface FollowUpWorkspace {
  workspaceId: string;
  /** The workspace's main agent: the one the open links land on. */
  agentId: string;
  /** As Paseo shows the workspace, else Follow-up's own title. */
  title: string;
  /** Paseo lifecycle status of the main agent (`running`, `idle`, `error`, ...) or `permission`. */
  agentStatus: string;
  /** Follow-up's Home group: needs | sending | running | waiting | later | quiet ("fixing" before Follow-up 2.0). */
  group: string;
  /** Follow-up's one line, e.g. "Needs you · Merge ready". */
  state: string;
  /**
   * Additive (Follow-up 2.3.1+): the colour Follow-up paints `state` with, so the browser never parses
   * the English. Absent from an older Follow-up, and dropped (not failed) when it is not one of these.
   */
  tone?: "attention" | "danger" | "success" | "accent" | "muted";
  /** Opens the main agent in the Paseo desktop app. */
  deepLink: string;
  /** Opens the same agent in the Paseo web app. */
  webUrl: string;
}

export interface FollowUpView {
  /** Most urgent first, at most three. Empty means Follow-up tracks the repository and no workspace owns this PR. */
  workspaces: FollowUpWorkspace[];
  /** How many more owners were left out. */
  more: number;
}

/** One Paseo machine reached through the primary machine's bridge. */
export interface ResolveRoute {
  routeId: string;
  routeLabel: string;
  bridgeAuthority: string;
  resolved: LocalResolveResponse | null;
  error: ErrorBody["error"] | null;
}

export interface ResolveResponse extends LocalResolveResponse {
  /**
   * Additive router result. Older extensions ignore this and keep using the
   * top-level local answer; newer ones show every route as a separate machine.
   */
  routes?: ResolveRoute[];
}

export interface SendResponse {
  ok: true;
  /** Additive daemon receipt; absent on older hosts. */
  deliveryStatus?: "queued";
  guidance?: string;
  agentId: string;
  workspaceId: string;
  workspaceCreated: boolean;
  workspaceLabel: string;
  /**
   * The branch actually checked out, which is not always `pr.headBranch`: when a
   * local branch of that name already exists, Paseo's `checkout-pr` creates a
   * uniquely suffixed local branch tracking `origin/<pr.headBranch>`.
   */
  branch: string | null;
  deepLink: string;
  title: string;
  /** Additive. True when this send created an agent; false when it messaged an existing one. */
  agentCreated?: boolean;
  /** Additive. `main` is returned only when an existing main agent was messaged. */
  dispatch?: AgentDispatch;
  /** Always present. True only under `SEND_TO_PASEO_DRY_RUN=1`. */
  dryRun: boolean;
}

// ---------------------------------------------------------------------------
// Surface RPC contracts
// ---------------------------------------------------------------------------

export const RecentSendSchema = z.object({
  id: z.string(),
  at: z.string(),
  prLabel: z.string(),
  prUrl: z.string(),
  workspaceLabel: z.string(),
  branch: z.string().nullable(),
  agentId: z.string().nullable(),
  deepLink: z.string().nullable(),
  title: z.string(),
  provider: z.string(),
  /**
   * Defaulted rather than required: history rows written before modes existed
   * must keep validating, or `load()` would discard the file — and with it the
   * user's pairing token.
   */
  modeId: z.string().nullable().default(null),
  workspaceCreated: z.boolean(),
  dryRun: z.boolean(),
  outcome: z.enum(["ok", "failed"]),
  error: z.string().nullable(),
  /**
   * Additive: whether the send started an agent or messaged the workspace's main
   * one. Optional so rows written before it existed keep validating (a failed
   * parse regenerates settings.json and with it the pairing token).
   */
  dispatch: AgentDispatchSchema.optional(),
  /** Additive: where the send came from. Absent means a pull request (every row written before Slack existed). */
  origin: z.enum(["pr", "slack"]).optional(),
});
export type RecentSend = z.infer<typeof RecentSendSchema>;

export const BridgeStatusSchema = z.object({
  state: z.enum(["starting", "running", "failed", "stopped"]),
  /** The port actually bound, or the configured port when not running. */
  port: z.number(),
  configuredPort: z.number(),
  error: z.string().nullable(),
  startedAt: z.string().nullable(),
  lastRequestAt: z.string().nullable(),
  requestCount: z.number(),
  paired: z.boolean(),
  dryRun: z.boolean(),
  /** Never the token itself, so the surface can render before a reveal. */
  tokenPreview: z.string(),
  defaultProvider: z.string().nullable(),
  /** Paseo agent profile the plugin follows, or null for "no profile". */
  defaultProfileId: z.string().nullable(),
  /** Explicit permission-mode override, or null to follow the chain. */
  defaultModeId: z.string().nullable(),
  agentDispatch: AgentDispatchSchema,
  /** Explicit HTTPS origin allowed to front this loopback-only bridge. */
  externalBridgeUrl: ExternalBridgeUrlSchema.nullable(),
  daemon: z.object({
    reachable: z.boolean(),
    version: z.string().nullable(),
    serverId: z.string().nullable(),
  }),
});
export type BridgeStatus = z.infer<typeof BridgeStatusSchema>;

export const AdditionalMachineSchema = z.object({
  id: z.string(),
  /** Paseo daemon identity. Null only for a route imported before v1.2.0 and not yet pinged. */
  serverId: z.string().nullable(),
  label: z.string(),
  bridgeUrl: ExternalBridgeUrlSchema,
  enabled: z.boolean(),
  machineName: z.string(),
  /** Preview only. The actual token never leaves the server except inside a connection code. */
  tokenPreview: z.string(),
});
export type AdditionalMachine = z.infer<typeof AdditionalMachineSchema>;

export const ProviderOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
});

export const ModeOptionSchema = z.object({
  provider: z.string(),
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
  isUnattended: z.boolean().optional(),
  colorTier: z.string().optional(),
});

/**
 * One of the user's saved Paseo agent profiles (`daemon.agentProfiles`).
 *
 * There is no way to reference a profile by id at agent-create time — applying
 * one is a field-by-field copy — so the plugin stores the id and re-reads the
 * fields on every send. Change the profile in Paseo and the next send follows.
 */
export const AgentProfileOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Bare provider id (`claude`). */
  provider: z.string(),
  model: z.string().nullable(),
  modeId: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
});
export type AgentProfileOption = z.infer<typeof AgentProfileOptionSchema>;

/**
 * One external command the plugin uses. Surfaced so the most discoverable place
 * in the product — the plugin's own settings screen — can answer "why is there
 * no PR title?" without anyone reading a log.
 */
export const DependencyReportSchema = z.object({
  name: z.string(),
  required: z.boolean(),
  state: z.enum(["ok", "degraded", "missing"]),
  path: z.string().nullable(),
  version: z.string().nullable(),
  detail: z.string(),
  hint: z.string(),
});
export type DependencyReportPayload = z.infer<typeof DependencyReportSchema>;

const SurfaceTargetSchema = z.object({
  /** Exact host owning this surface action; handlers reject a mismatched installation. */
  serverId: z.string().min(1).max(200),
});

export const getStatus = defineRpc({
  name: "send-to-paseo.status",
  input: SurfaceTargetSchema,
  output: z.object({
    status: BridgeStatusSchema,
    providers: z.array(ProviderOptionSchema),
    providersError: z.string().nullable(),
    modes: z.array(ModeOptionSchema),
    profiles: z.array(AgentProfileOptionSchema),
    profilesError: z.string().nullable(),
    recentSends: z.array(RecentSendSchema),
    /** Additive: the notice that sending from Slack is gone. `deleteAt`: where the old app can be deleted; null when it's in use elsewhere. */
    slackGone: z.object({ deleteAt: z.string().nullable() }).nullable().optional(),
    dependencies: z.array(DependencyReportSchema),
    additionalMachines: z.array(AdditionalMachineSchema),
  }),
});

/**
 * The sends that reached one agent, for the provenance card in its chat. Rows
 * carry no prompt text beyond the title the agent already shows.
 */
export const dispatchesForAgent = defineRpc({
  name: "send-to-paseo.dispatches.for-agent",
  input: SurfaceTargetSchema.extend({ agentId: z.string().min(1).max(200) }),
  output: z.object({ sends: z.array(RecentSendSchema) }),
});

/** Cheap enough for a sidebar row to poll: no provider, mode or dependency probes. */
const SummarySchema = z.object({
  state: BridgeStatusSchema.shape.state,
  paired: z.boolean(),
  lastSendAt: z.string().nullable(),
  lastSendFailed: z.boolean(),
  /** Additive: somebody who had Slack on hasn't read yet that it's gone. */
  slackGone: z.boolean().optional(),
});

export const getSummary = defineRpc({
  name: "send-to-paseo.summary",
  input: SurfaceTargetSchema,
  output: SummarySchema,
});

/**
 * The summary pushed (plugin subscriptions, Paseo 0.16+): its current value, then each change. A plain object rather
 * than `defineSubscription`, which the 0.14 SDK lacks; an older host refuses it and the sidebar keeps reading
 * `getSummary` every 15 s (`client/feed.ts`, invariant `push-before-poll`).
 */
export const summaryFeed = {
  name: "send-to-paseo.summary-feed",
  input: SurfaceTargetSchema,
  event: SummarySchema,
} as const;

export const revealToken = defineRpc({
  name: "send-to-paseo.token.reveal",
  input: SurfaceTargetSchema,
  output: z.object({ token: z.string() }),
});

export const regenerateToken = defineRpc({
  name: "send-to-paseo.token.regenerate",
  input: SurfaceTargetSchema,
  output: z.object({ token: z.string() }),
});

export const updateConfig = defineRpc({
  name: "send-to-paseo.config.update",
  input: SurfaceTargetSchema.extend({
    port: z.number().int().min(1).max(65535).optional(),
    /** Null clears the override and falls back to the daemon's own default. */
    defaultProvider: z.string().max(200).nullable().optional(),
    /** Null stops following a profile. */
    defaultProfileId: z.string().max(200).nullable().optional(),
    /** Null clears the override and falls back to the mode chain. */
    defaultModeId: z.string().max(200).nullable().optional(),
    agentDispatch: AgentDispatchSchema.optional(),
  followUpAgentId: z.string().min(1).max(200).optional(),
    /** Null removes the declared reverse-proxy origin. */
    externalBridgeUrl: ExternalBridgeUrlSchema.nullable().optional(),
  }),
  output: z.object({ status: BridgeStatusSchema, error: z.string().nullable() }),
});

export const clearRecentSends = defineRpc({
  name: "send-to-paseo.recent.clear",
  input: SurfaceTargetSchema,
  output: z.object({ removed: z.number() }),
});

/** "Got it" under the notice that sending from Slack is gone. */
export const dismissSlackGone = defineRpc({
  name: "send-to-paseo.slack-gone.dismiss",
  input: SurfaceTargetSchema,
  output: z.object({}),
});

export const addAdditionalMachine = defineRpc({
  name: "send-to-paseo.machine.add",
  input: SurfaceTargetSchema.extend({ connectionCode: z.string().trim().min(1).max(4096) }),
  output: z.object({ machine: AdditionalMachineSchema }),
});

export const updateAdditionalMachine = defineRpc({
  name: "send-to-paseo.machine.update",
  input: SurfaceTargetSchema.extend({
    id: z.string().min(1).max(200),
    label: z.string().max(120).optional(),
    enabled: z.boolean().optional(),
  }),
  output: z.object({ machine: AdditionalMachineSchema }),
});

export const removeAdditionalMachine = defineRpc({
  name: "send-to-paseo.machine.remove",
  input: SurfaceTargetSchema.extend({ id: z.string().min(1).max(200) }),
  output: z.object({ removed: z.boolean() }),
});

export const testAdditionalMachine = defineRpc({
  name: "send-to-paseo.machine.test",
  input: SurfaceTargetSchema.extend({ id: z.string().min(1).max(200) }),
  output: z.object({
    ok: z.boolean(),
    machineName: z.string().nullable(),
    detail: z.string(),
  }),
});

const ConnectionCodeResultSchema = z.object({
  ready: z.boolean(),
  code: z.string().nullable(),
  bridgeUrl: ExternalBridgeUrlSchema.nullable(),
  command: z.string(),
  error: z.string().nullable(),
});

export const getConnectionCode = defineRpc({
  name: "send-to-paseo.connection-code.get",
  input: SurfaceTargetSchema,
  output: ConnectionCodeResultSchema,
});

export const enablePrivateAccess = defineRpc({
  name: "send-to-paseo.private-access.enable",
  input: SurfaceTargetSchema,
  output: ConnectionCodeResultSchema,
});

// ---------------------------------------------------------------------------
// Pure formatting shared by the bridge and the surface
// ---------------------------------------------------------------------------

/**
 * The `paseo://` link that opens an agent in the Paseo app.
 *
 * A local reimplementation of `buildAgentDeepLink` from
 * `@getpaseo/protocol/agent-deep-link`, transcribed from
 * `packages/protocol/src/agent-deep-link.ts` in Paseo 0.7.0 and rechecked for
 * the v0.8 migration (verified against the published package implementation, which is
 * byte-identical in behaviour).
 *
 * It is copied rather than imported because `paseo plugin add` compiles a plugin
 * with *no installed packages*: the only specifiers the host makes resolvable are
 * its own SDK (`@getpaseo/plugin`, `@getpaseo/plugin/server`,
 * `@getpaseo/plugin/client`, `@getpaseo/plugin/client/react-native`), `zod`, `react`, `react/jsx-runtime`,
 * `react-native` and `@tanstack/react-query`. `@getpaseo/protocol` is not one of
 * them, so a value import from it fails the install with
 * `Could not resolve "@getpaseo/protocol/agent-deep-link"`. See
 * `plugin/VERIFICATION.md`.
 *
 * The upstream format is `paseo:/` + `/h/<serverId>/agent/<agentId>`, i.e.
 * `paseo://h/<serverId>/agent/<agentId>`, with each segment
 * `encodeURIComponent`-escaped and trimmed first. Re-check this against the
 * source above when bumping Paseo; a wrong format produces a link that opens
 * nothing rather than an error.
 */
export function buildAgentDeepLink(target: { serverId: string; agentId: string }): string {
  const serverId = target.serverId.trim();
  const agentId = target.agentId.trim();
  if (!serverId || !agentId) {
    throw new Error("Agent deep links require a server ID and agent ID.");
  }
  return `paseo://h/${encodeURIComponent(serverId)}/agent/${encodeURIComponent(agentId)}`;
}

/**
 * The Paseo web app's link for the same agent. The web app's
 * `/h/<serverId>/agent/<agentId>` route (Paseo 0.15.2,
 * `packages/app/src/app/h/[serverId]/agent/[agentId].tsx`) looks the agent's
 * workspace up and redirects there, exactly as the desktop app does for the
 * `paseo://` link, so both land in the workspace with its main agent open.
 * It opens only where that browser already has this server paired.
 */
export const PASEO_WEB_APP = "https://app.paseo.sh";
export function buildAgentWebLink(target: { serverId: string; agentId: string }): string {
  return `${PASEO_WEB_APP}${buildAgentDeepLink(target).slice("paseo:/".length)}`;
}

/** `github:acmegizmos/gizmo-poc#942`, the value of the `send-to-paseo/pr` label. */
export function prLabelValue(ref: PrRef): string {
  return `${ref.forge}:${ref.owner}/${ref.repo}#${ref.number}`;
}

/**
 * Length of a prompt as CONTRACT.md measures it: Unicode code points, not
 * UTF-16 code units, so an emoji or an astral-plane character counts once.
 */
export function promptLength(prompt: string): number {
  return [...prompt].length;
}

/** First line of the user's message, capped for the agent list. */
export function summarizePrompt(prompt: string): string {
  const firstLine = prompt.split("\n", 1)[0]?.trim() ?? "";
  if (firstLine.length <= MAX_TITLE_SUMMARY_CHARS) return firstLine;
  return `${firstLine.slice(0, MAX_TITLE_SUMMARY_CHARS - 1)}…`;
}

/** `PR #942 · Fix merge conflicts`, per CONTRACT.md "Agent metadata". */
export function buildAgentTitle(number: number, prompt: string): string {
  const summary = summarizePrompt(prompt);
  return summary === "" ? `PR #${number}` : `PR #${number} · ${summary}`;
}

/**
 * The context header prepended to the user's message, byte-for-byte as
 * CONTRACT.md "Prompt composition" specifies. `pageUrl` is the one documented
 * enrichment: CONTRACT.md says it is "used only to enrich the agent's opening
 * prompt", so it appears as a trailing `Page:` line and is otherwise absent.
 */
export function composePrompt(input: {
  ref: PrRef;
  pr: PrPayload;
  prompt: string;
  pageUrl?: string;
  /** Branch the target workspace is actually on, when known. */
  workspaceBranch?: string | null;
  /**
   * State of the stack pull request that owns `workspaceBranch`, when the
   * bridge could establish it. Only `merged` and `closed` change the wording;
   * see below for why they have to.
   */
  workspaceBranchState?: StackPrState | null;
  /**
   * Set only when `gh` could not describe the PR. The `Title:` and `Branch:`
   * lines are then omitted rather than filled with placeholders — telling an
   * agent it is on a branch nobody verified is how commits land in the wrong
   * place — and this sentence explains the gap instead. Prompt text is
   * behaviour, not wire shape, so this does not move `contract`.
   */
  prMetadataNote?: string;
}): string {
  const { ref, pr } = input;
  const note = input.prMetadataNote ?? "";
  const degraded = note !== "";
  const lines = [`[Sent from Graphite — ${ref.forge}/${ref.owner}/${ref.repo} PR #${ref.number}]`];
  if (!degraded) {
    lines.push(`Title: ${pr.title}`, `Branch: ${pr.headBranch} -> ${pr.baseBranch}`);
  }
  lines.push(`PR: ${pr.url}`);
  if (input.pageUrl !== undefined && input.pageUrl.trim() !== "") {
    lines.push(`Page: ${input.pageUrl.trim()}`);
  }
  if (degraded) {
    const workspaceBranch = input.workspaceBranch;
    if (typeof workspaceBranch === "string" && workspaceBranch !== "") {
      // Stated as fact, with no claim about whether it is this PR's branch —
      // without gh, nothing knows what this PR's branch is.
      lines.push(`Workspace branch: ${workspaceBranch}`);
    }
    lines.push(note);
    return `${lines.join("\n")}\n\n${input.prompt}`;
  }
  // One workspace per stack is a normal way to work, so an agent is often
  // started in a worktree checked out to a *sibling* branch. Saying nothing
  // would leave the agent believing it is on the PR branch — and committing
  // there. Tell it the truth instead of guessing what it should do about it.
  const workspaceBranch = input.workspaceBranch;
  if (
    typeof workspaceBranch === "string" &&
    workspaceBranch !== "" &&
    workspaceBranch !== pr.headBranch
  ) {
    // "a different branch of the same stack" reads as a live sibling, which is
    // wrong — and misleading in a way that matters — once the bridge can offer
    // a workspace sitting on a branch whose pull request is already merged or
    // closed. An agent told it is on a live sibling assumes the branch is
    // current; a merged branch is behind by construction, because the stack has
    // been restacked past it. The advice ("check out the PR's branch") is the
    // same in all three cases; only the description of where it is standing
    // changes.
    const state = input.workspaceBranchState ?? null;
    const own =
      state === "merged"
        ? "; its own pull request is already merged"
        : state === "closed"
          ? "; its own pull request was closed without merging"
          : "";
    const where =
      state === "merged"
        ? "this worktree is on a branch of this stack whose pull request has already been merged, so it may be behind the rest of the stack"
        : state === "closed"
          ? "this worktree is on a branch of this stack whose pull request was closed without merging, so it may be behind the rest of the stack"
          : "this worktree is on a different branch of the same stack";
    lines.push(
      `Workspace branch: ${workspaceBranch} (NOT this PR's branch${own})`,
      `Note: ${where}. If your change belongs to PR #${ref.number}, check out ${pr.headBranch} first.`,
    );
  }
  return `${lines.join("\n")}\n\n${input.prompt}`;
}
