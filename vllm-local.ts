/**
 * vLLM Local Provider Extension
 *
 * Provides a single /vllm command that:
 * 1. Queries local vLLM API for available models
 * 2. Lets user select which model to switch to
 * 3. Allows editing model configuration
 * 4. Saves config and switches to selected model
 *
 * No provider registration - vLLM models don't appear in /model dialog.
 */

import type { ExtensionAPI, ExtensionCommandContext, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { Container, SelectList, Text } from "@earendil-works/pi-tui";

// =============================================================================
// Types
// =============================================================================

/**
 * Auth config for a single endpoint. The key can be:
 * - Plain text:        "my-secret-key"
 * - Env var reference: "$MY_API_KEY"    (reads process.env.MY_API_KEY)
 * - Shell command:     "!cat ~/key"     (executes and uses stdout)
 */
export interface EndpointAuth {
  /** Auth key: plain text, $ENV_VAR, or !shell-command */
  key: string;
  /** HTTP header name (default: "Authorization") */
  header?: string;
  /** Prefix before the key (default: "Bearer ") */
  prefix?: string;
}

interface VllmConfig {
  endpoint: string;
  ports?: (number | string)[];
  /** Default auth applied to all endpoints unless overridden per-endpoint */
  auth?: EndpointAuth;
  /** Per-endpoint auth overrides keyed by the full endpoint URL */
  endpoints?: {
    [endpointUrl: string]: EndpointAuth;
  };
  defaults: {
    supportsDeveloperRole: boolean;
    supportsReasoningEffort: boolean;
    supportsUsageInStreaming: boolean;
    maxTokensField: "max_tokens" | "max_completion_tokens";
    requiresAssistantAfterToolResult: boolean;
    requiresToolResultName: boolean;
    supportsStore: boolean;
  };
  models: {
    [modelId: string]: {
      api: "openai-completions" | "openai-responses" | "anthropic-messages";
      reasoning: boolean;
      contextWindow: number;
      maxTokens: number;
      thinkingFormat?: "deepseek" | "qwen-chat-template" | null;
      // Per-model override of pi's thinking-level menu. null hides a level.
      // When unset the extension derives it from the server's reasoning_effort enum.
      thinkingLevelMap?: { [level: string]: string | null };
      // Accepted reasoning_effort levels, stored per model id (like contextWindow)
      // when you reload them in the /vllm configure flow. Absent = not yet stored.
      thinkingLevels?: string[];
      temperatureScale: number;
    };
  };
}

// =============================================================================
// Default Configuration
// =============================================================================

const DEFAULT_PORTS = [11434, 11435, 11436, 11437, 11438, 11439];

/** Extract env var name from a string like "$MY_KEY" or "${MY_KEY}" */
function extractEnvVar(name: string): string {
  // Handle ${VAR} and $VAR forms
  const m = name.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/);
  return m ? m[1] : "";
}

/**
 * Resolve an auth key string. Supports:
 * - Plain text: "my-key"          -> returns "my-key"
 * - Env var:   "$MY_KEY"         -> reads process.env.MY_KEY
 * - Shell cmd: "!cat ~/key"      -> executes and returns stdout (trimmed)
 */
export async function resolveAuthKey(key: string): Promise<string> {
  if (!key) return "";
  // Shell command: starts with !
  if (key.startsWith("!")) {
    const cmd = key.slice(1).trim();
    const { exec } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execP = promisify(exec);
    try {
      const { stdout } = await execP(cmd, { timeout: 10000 });
      return stdout.trim();
    } catch (err) {
      console.warn(`Auth key command failed: ${cmd}`, err);
      return "";
    }
  }
  // Env var reference
  const envName = extractEnvVar(key);
  if (envName && process.env[envName]) {
    return process.env[envName]!;
  }
  // Plain text
  return key;
}

/**
 * Build a complete auth header value from an EndpointAuth config and a
 * raw key string (which has already been resolved via resolveAuthKey).
 * Defaults: header="Authorization", prefix="Bearer "
 */
function buildAuthHeaderValue(auth: EndpointAuth | undefined, resolvedKey: string): string {
  if (!resolvedKey) return "";
  const prefix = auth?.prefix ?? "Bearer ";
  return `${prefix}${resolvedKey}`;
}

/** Get the auth config for a given endpoint URL. Uses per-endpoint override if present, else falls back to top-level auth. */
function getAuthForEndpoint(
  config: Pick<VllmConfig, "auth" | "endpoints">,
  endpoint: string
): EndpointAuth | undefined {
  return config.endpoints?.[endpoint] ?? config.auth;
}

/** Result of a model discovery attempt, tracking auth failures. */
interface DiscoverResult {
  endpoint: string;
  models: ServedModel[] | null;
  /** HTTP status code if the request failed, undefined otherwise */
  httpStatus?: number;
}

/**
 * Prompt the user for auth credentials for a single endpoint that failed auth.
 * Supports three input modes: plain text, env var ($VAR), and shell command (!cmd).
 * Returns the auth config to save, or null if cancelled.
 */
async function promptAuthForEndpoint(
  endpoint: string,
  ctx: ExtensionCommandContext,
  httpStatus?: number
): Promise<EndpointAuth | null> {
  const statusMsg = httpStatus ? ` (HTTP ${httpStatus})` : "";
  const currentAuth = getAuthForEndpoint(
    { auth: undefined, endpoints: undefined },
    endpoint
  );
  const hasExistingKey = currentAuth?.key;

  // Show current auth state (redacted)
  let existingHint = "";
  if (hasExistingKey) {
    const isShell = currentAuth.key.startsWith("!");
    const isEnv = currentAuth.key.includes("$");
    existingHint = isShell
      ? "Current auth: shell command (redacted)"
      : isEnv
      ? `Current auth: env var ${currentAuth.key} (redacted)`
      : `Current auth: set (redacted) - header=${currentAuth.header ?? "Authorization"}, prefix=${currentAuth.prefix ?? "Bearer "}`;
  }

  // Step 1: Choose auth mode
  const modes = ["Plain text key", "Environment variable ($VAR)", "Shell command (!cmd)", "Remove existing auth", "Skip this endpoint"];
  const selectedMode = await ctx.ui.select(
    `Auth required for ${endpoint}${statusMsg}${existingHint ? "\n" + existingHint : ""}`,
    modes
  );
  if (!selectedMode) return null;

  if (selectedMode === "Remove existing auth") {
    // Will be handled by caller
    return { key: "" };
  }
  if (selectedMode === "Skip this endpoint") {
    return null; // Signal to skip entirely
  }

  // Step 2: Get the key value
  const placeholder = selectedMode === "Shell command (!cmd)"
    ? "!cat ~/secret" // Shell command
    : selectedMode === "Environment variable ($VAR)"
    ? "MY_API_KEY"     // Env var name (without $)
    : "sk-...";        // Plain text

  const keyInput = await ctx.ui.input(
    selectedMode === "Shell command (!cmd)"
      ? "Shell command to retrieve the key (run with ! prefix):"
      : selectedMode === "Environment variable ($VAR)"
      ? "Environment variable name (without $):"
      : "API key (plain text):",
    ""
  );
  if (keyInput === undefined || !keyInput.trim()) return null;

  let key: string;
  if (selectedMode === "Shell command (!cmd)") {
    key = "!" + keyInput.trim();
  } else if (selectedMode === "Environment variable ($VAR)") {
    key = "$" + keyInput.trim();
  } else {
    key = keyInput.trim();
  }

  // Step 3: Optional custom header/prefix (show if not defaults)
  const header = currentAuth?.header ?? "Authorization";
  const prefix = currentAuth?.prefix ?? "Bearer ";

  // Just use defaults - advanced config can be edited in the JSON file directly
  // or we can add more UI later if needed. For now, keep it simple.

  return { key, header, prefix };
}

const DEFAULT_CONFIG: VllmConfig = {
  endpoint: "http://localhost:11434/v1",
  ports: [...DEFAULT_PORTS],
  defaults: {
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
    supportsUsageInStreaming: false,
    maxTokensField: "max_tokens",
    requiresAssistantAfterToolResult: false,
    requiresToolResultName: false,
    supportsStore: false,
  },
  models: {},
};

const DEFAULT_MODEL_CONFIG = {
  api: "openai-completions" as const,
  reasoning: true,
  contextWindow: 131072,
  maxTokens: 16384,
  thinkingFormat: null as "deepseek" | "qwen-chat-template" | null,
  temperatureScale: 1,
};

// =============================================================================
// Configuration File Management
// =============================================================================

const CONFIG_PATH = path.join(process.env.HOME || "/", ".pi/agent/vllm-local.json");

// Build identity. package.json gives the release number; the content hash of this
// file gives the actual loaded build. /vllm --version compares the two so a stale
// extension (edited on disk, not reloaded) is visible instead of silently assumed.
const EXTENSION_URL = import.meta.url;
export const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL("./package.json", EXTENSION_URL), "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

function buildFingerprint(): string {
  try {
    return createHash("sha256").update(fs.readFileSync(new URL(EXTENSION_URL), "utf8")).digest("hex").slice(0, 12);
  } catch {
    return "unknown";
  }
}
export const LOADED_BUILD = buildFingerprint();

function loadConfig(): VllmConfig {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const data = fs.readFileSync(CONFIG_PATH, "utf8");
      return { ...DEFAULT_CONFIG, ...JSON.parse(data) };
    } else {
      // Config file doesn't exist - write defaults
      saveConfig(DEFAULT_CONFIG);
      return DEFAULT_CONFIG;
    }
  } catch (error) {
    console.error("Failed to load vLLM config:", error);
    return DEFAULT_CONFIG;
  }
}

function saveConfig(config: VllmConfig): void {
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  } catch (error) {
    console.error("Failed to save vLLM config:", error);
  }
}

export function endpointForPort(portOrEndpoint: string | number, baseEndpoint = "http://localhost:11434/v1"): string {
  const p = String(portOrEndpoint).trim();
  if (!p) return baseEndpoint;
  if (/^\d+$/.test(p)) {
    const url = new URL(baseEndpoint);
    url.port = p;
    return url.toString().replace(/\/$/, "");
  }
  return p;
}

export function resolveEndpoints(config: Pick<VllmConfig, "endpoint" | "ports">): string[] {
  const entries = config.ports ?? DEFAULT_PORTS;
  const out: string[] = [];
  for (const entry of entries) {
    const m = typeof entry === "string" ? entry.trim().match(/^(\d+)-(\d+)$/) : null;
    if (m) {
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (end >= start && end - start <= 100) {
        for (let p = start; p <= end; p++) out.push(endpointForPort(p, config.endpoint));
        continue;
      }
    }
    out.push(endpointForPort(entry, config.endpoint));
  }
  const deduped = [...new Set(out)];
  return deduped.length > 0 ? deduped : [config.endpoint];
}

export function parseTokenCount(s: string): number {
  const m = s.trim().match(/^(\d+(?:\.\d+)?)([km])?$/i);
  if (!m) return NaN;
  const mult = !m[2] ? 1 : m[2].toUpperCase() === "K" ? 1024 : 1024 * 1024;
  return Math.floor(parseFloat(m[1]) * mult);
}

function getOrDefaultModelConfig(
  modelId: string,
  maxModelLen?: number
): VllmConfig["models"][string] {
  const heuristic = detectCapabilities(modelId);
  return {
    ...DEFAULT_MODEL_CONFIG,
    ...heuristic,
    contextWindow: maxModelLen ?? DEFAULT_MODEL_CONFIG.contextWindow,
    maxTokens: (maxModelLen) ? Math.floor(maxModelLen / 16) : DEFAULT_MODEL_CONFIG.maxTokens
  };
}

function detectCapabilities(modelId: string): Partial<VllmConfig["models"][string]> {
  const lowerId = modelId.toLowerCase();

  if (lowerId.includes("deepseek")) {
    return { thinkingFormat: "deepseek" };
  }

  if (lowerId.includes("qw")) {
    return { thinkingFormat: "qwen-chat-template" };
  }

  return {};
}

const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

// Translate the server's accepted reasoning_effort literals into pi's level map.
// A level the server rejects is set to null so pi hides it instead of sending a
// value vLLM will 400 on. "off" only maps to "none" when the server accepts it;
// otherwise it is left undefined so pi applies its per-format disable instead.
export function thinkingLevelMapFrom(levels: string[]): { [level: string]: string | null } {
  const accepted = new Set(levels);
  const map: { [level: string]: string | null } = {};
  for (const level of EXTENDED_THINKING_LEVELS) {
    if (level === "off") {
      if (accepted.has("none")) map.off = "none";
      continue;
    }
    map[level] = accepted.has(level) ? level : null;
  }
  return map;
}

// pi's request builder sends `thinkingLevelMap[level] ?? level`, so a level the map
// marks null (hidden) still goes out as its own name. Catch that here: if the map
// hides this value, or (no map) the schema enum rejects it, drop it rather than 400.
export function shouldDropEffort(
  level: string,
  modelMap?: { [l: string]: string | null },
  schemaLevels?: string[] | null
): boolean {
  if (modelMap) return modelMap[level] === null;
  return Array.isArray(schemaLevels) ? !schemaLevels.includes(level) : false;
}

// =============================================================================
// Model Discovery
// =============================================================================

interface ServedModel {
  id: string;
  name?: string;
  root?: string;
  max_model_len?: number;
  context_window?: number;
  max_tokens?: number;
  endpoint?: string;
}

// The reasoning_effort enum lives in the request schema and is validated before
// model lookup, so it is server-wide. It is only the *universe* of values the
// server will parse: each model's chat template can reject more (e.g. DeepSeek
// V4.1 accepts only low|high|xhigh|max and 400s on medium/minimal). Probe it once
// per endpoint; null means "no signals", leave pi's defaults.
const levelCache = new Map<string, string[] | null>();

const DEFAULT_REASONING_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Probe the server's OpenAPI spec for the reasoning_effort enum. */
async function probeReasoningLevels(endpoint: string, auth?: EndpointAuth): Promise<string[] | null> {
  const cached = levelCache.get(endpoint);
  if (cached !== undefined) return cached;
  let levels: string[] | null = null;
  try {
    const url = new URL(endpoint);
    url.pathname = "/openapi.json";
    const headers: Record<string, string> = {};
    if (auth) {
      const key = await resolveAuthKey(auth.key);
      const authValue = buildAuthHeaderValue(auth, key);
      if (authValue) {
        headers[auth.header ?? "Authorization"] = authValue;
      }
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(2000), headers });
    if (response.ok) {
      const spec = await response.json();
      const anyOf = spec?.components?.schemas?.ChatCompletionRequest?.properties?.reasoning_effort?.anyOf;
      const enumVals = Array.isArray(anyOf) ? anyOf.find((o: any) => Array.isArray(o?.enum))?.enum : undefined;
      if (Array.isArray(enumVals)) levels = enumVals as string[];
    }
  } catch {
    // Unreachable/older server: fall through with null.
  }
  levelCache.set(endpoint, levels);
  return levels;
}

// Legacy wrapper for backwards compatibility — resolves auth from a full config.
export async function probeReasoningLevelsWithConfig(endpoint: string, config: Pick<VllmConfig, "auth" | "endpoints">): Promise<string[] | null> {
  const auth = getAuthForEndpoint(config, endpoint);
  return probeReasoningLevels(endpoint, auth);
}

// Which of the schema-valid levels this specific model's chat template accepts.
// vLLM exposes this nowhere, so probe it: one 1-token request per level, and the
// template 400s on the ones it rejects. null = undetermined (network/5xx), so we
// leave pi's defaults instead of hiding levels we couldn't confirm.
const modelLevelCache = new Map<string, string[] | null>();

async function levelAccepted(endpoint: string, modelId: string, level: string, auth?: EndpointAuth): Promise<boolean | null> {
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (auth) {
      const key = await resolveAuthKey(auth.key);
      const authValue = buildAuthHeaderValue(auth, key);
      if (authValue) {
        headers[auth.header ?? "Authorization"] = authValue;
      }
    }
    const response = await fetch(`${endpoint}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
        reasoning_effort: level,
      }),
      signal: AbortSignal.timeout(3000),
    });
    if (response.ok) return true;
    if (response.status === 400) return false; // template rejected this level
    return null;
  } catch {
    return null;
  }
}

export async function probeModelLevels(
  endpoint: string,
  modelId: string,
  candidates: string[],
  force = false
): Promise<string[] | null> {
  const key = `${endpoint}|${modelId}`;
  if (!force) {
    const cached = modelLevelCache.get(key);
    if (cached !== undefined) return cached;
  }
  // Note: auth must be passed from caller; probeServedLevels threads it through.
  const results = await Promise.all(candidates.map(async (l) => [l, await levelAccepted(endpoint, modelId, l)] as const));
  // Any indeterminate probe (network/5xx) makes a partial set untrustworthy.
  const accepted = results.every(([, ok]) => ok !== null)
    ? results.filter(([, ok]) => ok).map(([l]) => l)
    : [];
  const value = accepted.length > 0 ? accepted : null;
  modelLevelCache.set(key, value);
  return value;
}

// Probe once per distinct root (aliases share one chat template) and fan the
// result out to every served id. Capped so a big catalog can't stall startup.
export async function probeServedLevels(
  endpoint: string,
  served: ServedModel[],
  candidates: string[],
  auth?: EndpointAuth,
  force = false
): Promise<{ [id: string]: string[] | null }> {
  const out: { [id: string]: string[] | null } = {};
  const roots = new Map<string, string>();
  for (const m of served) {
    const root = m.root ?? m.id;
    if (!roots.has(root)) roots.set(root, m.id);
  }
  if (roots.size > 12) return out; // ponytail: skip probing big catalogs; persist a cache if it ever matters
  await Promise.all([...roots].map(async ([root, id]) => {
    const accepted = await probeModelLevelsWithAuth(endpoint, id, candidates, auth, force);
    for (const m of served) if ((m.root ?? m.id) === root) out[m.id] = accepted;
  }));
  return out;
}

/** probeModelLevels with auth support — wrapper for internal use */
async function probeModelLevelsWithAuth(
  endpoint: string,
  modelId: string,
  candidates: string[],
  auth?: EndpointAuth,
  force = false
): Promise<string[] | null> {
  const key = `${endpoint}|${modelId}`;
  if (!force) {
    const cached = modelLevelCache.get(key);
    if (cached !== undefined) return cached;
  }
  const results = await Promise.all(candidates.map(async (l) => [l, await levelAccepted(endpoint, modelId, l, auth)] as const));
  const accepted = results.every(([, ok]) => ok !== null)
    ? results.filter(([, ok]) => ok).map(([l]) => l)
    : [];
  const value = accepted.length > 0 ? accepted : null;
  modelLevelCache.set(key, value);
  return value;
}

async function discoverModels(endpoint: string, auth?: EndpointAuth): Promise<ServedModel[]> {
  // Short timeout: pi awaits the extension factory, so a dead server must not stall startup
  const headers: Record<string, string> = {};
  if (auth) {
    const key = await resolveAuthKey(auth.key);
    const authValue = buildAuthHeaderValue(auth, key);
    if (authValue) {
      headers[auth.header ?? "Authorization"] = authValue;
    }
  }
  const response = await fetch(`${endpoint}/models`, { signal: AbortSignal.timeout(2000), headers });
  if (!response.ok) {
    throw new Error(`Failed to fetch models: ${response.statusText}`);
  }
  const data = await response.json();
  // vLLM returns { object: "list", data: [...] }
  // each model has max_model_len from vLLM API
  return (data.data || data.models || []).map((m: any) => ({
    ...m,
    endpoint,
    context_window: m.max_model_len,
    max_tokens: 16384,
  }));
}

/**
 * Discover models at a single endpoint, returning detailed info including auth failure status.
 * Returns null for models if the request failed (with httpStatus set).
 *
 * Handles both vLLM servers (with max_model_len, root, etc.) and minimal servers
 * (sglang, text-generation-inference, etc.) that only provide an id/name.
 */
async function discoverModelsWithStatus(
  endpoint: string,
  auth?: EndpointAuth
): Promise<DiscoverResult> {
  const headers: Record<string, string> = {};
  if (auth) {
    const key = await resolveAuthKey(auth.key);
    const authValue = buildAuthHeaderValue(auth, key);
    if (authValue) {
      headers[auth.header ?? "Authorization"] = authValue;
    }
  }
  try {
    const response = await fetch(`${endpoint}/models`, { signal: AbortSignal.timeout(2000), headers });
    if (!response.ok) {
      return { endpoint, models: null, httpStatus: response.status };
    }
    const data = await response.json();
    const models = (data.data || data.models || []).map((m: any) => {
      // vLLM provides max_model_len; sglang/minimal APIs may not.
      const maxModelLen = m.max_model_len;
      return {
        ...m,
        endpoint,
        // Default context_window: use max_model_len if available, otherwise a reasonable default.
        context_window: maxModelLen ?? undefined,
        // Default max_tokens: 8K for minimal servers, 16K for vLLM (if max_model_len exists).
        max_tokens: maxModelLen ? Math.floor(maxModelLen / 16) : 8192,
      };
    });
    return { endpoint, models };
  } catch {
    // Network error (not auth) - no models but no specific status
    return { endpoint, models: null };
  }
}

/**
 * Probe whether the server is vLLM (has /openapi.json with reasoning_effort) or a minimal API.
 * Returns true if the server appears to be vLLM-compatible, false otherwise.
 */
export async function probeServerType(endpoint: string, auth?: EndpointAuth): Promise<"vllm" | "minimal"> {
  // Try to get the OpenAPI spec - vLLM has /openapi.json
  try {
    const url = new URL(endpoint);
    url.pathname = "/openapi.json";
    const headers: Record<string, string> = {};
    if (auth) {
      const key = await resolveAuthKey(auth.key);
      const authValue = buildAuthHeaderValue(auth, key);
      if (authValue) {
        headers[auth.header ?? "Authorization"] = authValue;
      }
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(2000), headers });
    if (response.ok) {
      const spec = await response.json();
      // vLLM has ChatCompletionRequest with reasoning_effort
      if (spec?.components?.schemas?.ChatCompletionRequest?.properties?.reasoning_effort) {
        return "vllm";
      }
      // Has chat/completions endpoint but no reasoning_effort: minimal vLLM or compatible
      if (spec?.paths?.["/chat/completions"]) {
        return "minimal";
      }
    }
  } catch {
    // Can't reach OpenAPI - try a simpler probe
  }
  
  // Fallback: try to hit a chat/completions endpoint and see if it returns vLLM-style response
  try {
    const response = await fetch(`${endpoint}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "hi" }], max_tokens: 1 }),
      signal: AbortSignal.timeout(2000),
    });
    // If we get a 404 on chat/completions, it's not an OpenAI-compatible API
    // Otherwise, assume minimal (vLLM without OpenAPI probe)
    if (response.status !== 404) {
      return "minimal";
    }
  } catch {
    // Can't reach server
  }
  
  return "minimal";
}

/** Discover models at a single endpoint, returning both the models and the auth config used. */
async function discoverModelsWithAuth(
  endpoint: string,
  auth: EndpointAuth | undefined
): Promise<ServedModel[]> {
  return discoverModels(endpoint, auth);
}

// Scan all configured endpoints in parallel, preserving configured port order.
// Returns a map of endpoint -> results, including auth failure info.
export async function discoverAllModelsWithStatus(
  endpoints: string[],
  config: Pick<VllmConfig, "auth" | "endpoints">
): Promise<Map<string, DiscoverResult>> {
  const results = await Promise.all(
    endpoints.map(async (ep) => {
      const auth = getAuthForEndpoint(config, ep);
      return discoverModelsWithStatus(ep, auth);
    })
  );
  const map = new Map<string, DiscoverResult>();
  for (const r of results) {
    map.set(r.endpoint, r);
  }
  return map;
}

/** Legacy discoverAllModels that returns just the models (no status). */
export async function discoverAllModels(
  endpoints: string[],
  config: Pick<VllmConfig, "auth" | "endpoints">
): Promise<ServedModel[]> {
  const statusMap = await discoverAllModelsWithStatus(endpoints, config);
  const all: ServedModel[] = [];
  for (const result of statusMap.values()) {
    if (result.models) all.push(...result.models);
  }
  return all;
}

// First-port-wins deduplication by model id.
export function firstMatchById(served: ServedModel[]): ServedModel[] {
  const seen = new Set<string>();
  const out: ServedModel[] = [];
  for (const m of served) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      out.push(m);
    }
  }
  return out;
}

// =============================================================================
// Model Registry
// =============================================================================

function toModelObj(
  id: string,
  cfg: VllmConfig["models"][string],
  endpoint: string,
  serverType: "vllm" | "minimal" = "vllm"
): ProviderModelConfig & { provider: string } {
  return {
    id,
    name: id,
    provider: "vllm-local", // setModel resolves auth via model.provider — must be set
    api: cfg.api as any,
    baseUrl: endpoint,
    reasoning: cfg.reasoning,
    input: ["text"],
    thinkingLevelMap: cfg.thinkingLevelMap,
    compat: {
      supportsDeveloperRole: false,
      // Only advertise reasoning support for vLLM servers with reasoning_effort enum
      supportsReasoningEffort: serverType === "vllm" && cfg.reasoning,
      thinkingFormat: cfg.thinkingFormat ?? undefined,
      temperatureScale: cfg.temperatureScale,
    } as ProviderModelConfig["compat"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: cfg.contextWindow,
    maxTokens: cfg.maxTokens,
  };
}

// The registry mirrors what the server actually serves; config.models is a
// *config store* (settings persist for models that come and go), not a model
// list. Registering the union meant every model ever configured stayed
// selectable and resumable long after the server stopped serving it.
//
// Pass served=[] only when the server is unreachable: then we fall back to the
// saved set so pi can still bind a restored vllm-local model on resume.
function portLabel(endpoint?: string): string {
  if (!endpoint) return "";
  try {
    const u = new URL(endpoint);
    return u.port || (u.protocol === "https:" ? "443" : "80");
  } catch {
    return endpoint;
  }
}

export function buildModelRegistry(
  config: VllmConfig,
  served: ServedModel[],
  servedLevels?: string[] | { [endpoint: string]: string[] | null } | null,
  perModelLevels?: { [key: string]: string[] | null },
  serverTypes?: { [endpoint: string]: "vllm" | "minimal" }
): ProviderModelConfig[] {
  const deduped = firstMatchById(served);
  const ids = deduped.length > 0 ? deduped.map((m) => m.id) : Object.keys(config.models);
  return [...new Set(ids)].map((id) => {
    const match = deduped.find((m) => m.id === id);
    const ep = match?.endpoint ?? config.endpoint;
    const maxModelLen = match?.context_window ?? match?.max_model_len;
    const serverType = serverTypes?.[ep] ?? "vllm";
    const cfg = { ...getOrDefaultModelConfig(id, maxModelLen), ...config.models[id] };
    // Explicit thinkingLevelMap wins, then levels stored on the model config, then
    // an in-memory probe, then the schema universe.
    const epSchemaLevels = Array.isArray(servedLevels) || servedLevels === null
      ? servedLevels
      : servedLevels?.[ep];
    const levels = cfg.thinkingLevels ?? perModelLevels?.[`${ep}|${id}`] ?? perModelLevels?.[id] ?? epSchemaLevels;
    if (cfg.reasoning && !cfg.thinkingLevelMap && levels?.length) {
      cfg.thinkingLevelMap = thinkingLevelMapFrom(levels);
    }
    return toModelObj(id, cfg, ep, serverType);
  });
}

// vLLM serves each model under several ids (its repo path, "default", and any
// --served-model-name aliases), all sharing one `root`. Alias count is not
// model count, so collapse by root before deciding "is there exactly one?".
export function distinctServedModels(served: ServedModel[]): ServedModel[] {
  const byRoot = new Map<string, ServedModel>();
  for (const m of served) {
    const root = m.root ?? m.id;
    const incumbent = byRoot.get(root);
    // Prefer the canonical id (id === root), then any non-"default" alias.
    if (!incumbent || m.id === root || (incumbent.id !== root && incumbent.id === "default")) {
      byRoot.set(root, m);
    }
  }
  return [...byRoot.values()];
}

// =============================================================================
// Extension
// =============================================================================

// Resolve the resolved auth key for an endpoint, so it can be passed through
// to pi.registerProvider when the provider is registered.
async function resolveAuthValue(auth: EndpointAuth | undefined): Promise<string> {
  if (!auth) return "";
  const key = await resolveAuthKey(auth.key);
  return buildAuthHeaderValue(auth, key);
}

/** Server type per endpoint: 'vllm' if vLLM with reasoning support, 'minimal' otherwise. */
const serverTypeCache = new Map<string, "vllm" | "minimal">();

/** Detect the server type (vLLM with full API vs minimal/sglang) and cache it. */
async function getServerType(endpoint: string, auth?: EndpointAuth): Promise<"vllm" | "minimal"> {
  const cached = serverTypeCache.get(endpoint);
  if (cached) return cached;
  const type = await probeServerType(endpoint, auth);
  serverTypeCache.set(endpoint, type);
  return type;
}

// Probe once per distinct endpoint + root (aliases share one chat template)
// and fan the result out keyed by `${endpoint}|${id}`.
// For minimal servers (sglang, etc.), skips reasoning level probing.
async function probeAllEndpoints(
  config: VllmConfig,
  served: ServedModel[],
  force = false
): Promise<{ schemaByEp: { [ep: string]: string[] | null }; perModelLevels: { [key: string]: string[] | null }; serverTypes: { [ep: string]: "vllm" | "minimal" } }> {
  const endpoints = [...new Set(served.map((m) => m.endpoint ?? config.endpoint))];
  
  // Detect server type for each endpoint
  const typeByEp = await Promise.all(
    endpoints.map(async (ep) => {
      const auth = getAuthForEndpoint(config, ep);
      return [ep, await getServerType(ep, auth)] as const;
    })
  );
  const serverTypes = Object.fromEntries(typeByEp);
  
  // Only probe reasoning levels for vLLM servers
  const schemaEntries = await Promise.all(
    endpoints.map(async (ep) => {
      const auth = getAuthForEndpoint(config, ep);
      // Skip reasoning probing for minimal servers
      if (serverTypes[ep] === "minimal") {
        return [ep, null as string[] | null] as const;
      }
      return [ep, await probeReasoningLevels(ep, auth)] as const;
    })
  );
  const schemaByEp = Object.fromEntries(schemaEntries);
  const perModelLevels: { [key: string]: string[] | null } = {};
  await Promise.all(endpoints.map(async (ep) => {
    // Skip level probing for minimal servers
    if (serverTypes[ep] === "minimal") return;
    const auth = getAuthForEndpoint(config, ep);
    const epModels = served.filter(
      (m) => (m.endpoint ?? config.endpoint) === ep &&
        !config.models[m.id]?.thinkingLevels &&
        !config.models[m.id]?.thinkingLevelMap
    );
    if (epModels.length === 0) return;
    const levels = await probeServedLevels(ep, epModels, schemaByEp[ep] ?? DEFAULT_REASONING_LEVELS, auth, force);
    for (const [id, val] of Object.entries(levels)) {
      perModelLevels[`${ep}|${id}`] = val;
    }
  }));
  return { schemaByEp, perModelLevels, serverTypes };
}

export default async function (pi: ExtensionAPI) {
  // Register saved + served models at startup so pi can resolve the persisted
  // model choice (pi.setModel also records defaultModel; unregistered provider
  // was why boot/resume fell back to the next provider).
  const bootConfig = loadConfig();
  const bootEndpoints = resolveEndpoints(bootConfig);
  const served = await discoverAllModels(bootEndpoints, bootConfig);
  const { schemaByEp, perModelLevels, serverTypes } = await probeAllEndpoints(bootConfig, served);
  const bootModels = buildModelRegistry(bootConfig, served, schemaByEp, perModelLevels, serverTypes);
  if (bootModels.length > 0) {
    // Resolve the auth key for the first endpoint and pass it to pi.registerProvider.
    const firstEp = bootModels[0].baseUrl ?? bootConfig.endpoint;
    const auth = getAuthForEndpoint(bootConfig, firstEp);
    const apiKey = await resolveAuthValue(auth);
    pi.registerProvider("vllm-local", {
      baseUrl: firstEp,
      apiKey: apiKey || "local-model",
      api: "openai-completions",
      models: bootModels,
    });
  }

  // pi.setModel is a runtime action — calling it in the factory throws
  // "Extension runtime not initialized". Auto-adopt happens at session_start,
  // and only if pi restored a vllm-local model that the server no longer serves.
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.model?.provider !== "vllm-local" || served.length === 0) return;
    const staleId = ctx.model.id;
    if (served.some((m) => m.id === staleId)) return; // model still served, nothing to do
    const distinct = distinctServedModels(served);
    const target = distinct.length === 1
      ? buildModelRegistry(bootConfig, served, schemaByEp, perModelLevels, serverTypes).find((m) => m.id === distinct[0].id)
      : undefined;
    if (target) {
      await pi.setModel(target);
      ctx.ui.notify(`vLLM no longer serves ${staleId}; switched to ${target.id}`, "info");
    } else {
      ctx.ui.notify(`vLLM no longer serves ${staleId}. Run /vllm to pick a model.`, "warning");
    }
  });

  // Intercept outgoing requests to vLLM and apply temperature scaling
  pi.on("before_provider_request", (event, ctx) => {
    // Only apply to our provider
    if (ctx.model?.provider !== "vllm-local") return;

    const modelId = ctx.model?.id;
    if (!modelId) return;

    const config = loadConfig();
    const activeEndpoint = (ctx.model as any)?.baseUrl || config.endpoint;

    // Never ship a reasoning_effort a gate rejects: vLLM validates the schema
    // before model lookup and the chat template after it, so either can 400. Use
    // the registered model's map (pi sends map[level] ?? level, so a level hidden
    // with null still goes out as itself), falling back to the schema enum.
    const payload = event.payload as any;
    if (typeof payload.reasoning_effort === "string" &&
        shouldDropEffort(payload.reasoning_effort, (ctx.model as any)?.thinkingLevelMap, levelCache.get(activeEndpoint))) {
      delete payload.reasoning_effort;
    }

    const modelConfig = config.models[modelId];
    if (!modelConfig) return;

    const scale = modelConfig.temperatureScale ?? 1;
    if (scale === 1) return; // No scaling needed

    // Apply to OpenAI Chat Completions payload (most common for local servers)
    if ("temperature" in event.payload) {
      event.payload.temperature = (event.payload.temperature ?? 1) * scale;
    }
  });
  // Command: /vllm [port] - Discover models, select one, edit config, switch to it
  pi.registerCommand("vllm", {
    description: "Switch to a vLLM model and configure it (optional: /vllm [port] | --version)",
    handler: async (args, ctx) => {
      const flag = args?.trim();
      if (flag === "--version" || flag === "-v") {
        // Report the loaded build, and flag if disk has moved on since load.
        const disk = buildFingerprint();
        const suffix = disk !== LOADED_BUILD ? ` (disk has ${disk}; run /reload)` : "";
        ctx.ui.notify(`vllm-local ${VERSION} · build ${LOADED_BUILD}${suffix}`, "info");
        return;
      }

      // Check if we're in TUI mode
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/vllm is only available in TUI mode", "warning");
        return;
      }

      // Load config: explicit arg scans just that port/URL; otherwise scan configured ports
      const config = loadConfig();
      const explicitArg = args?.trim();
      const scanEndpoints = explicitArg
        ? [endpointForPort(explicitArg, config.endpoint)]
        : resolveEndpoints(config);

      // Discover models across configured endpoints, tracking auth failures
      let statusMap: Map<string, DiscoverResult>;
      if (explicitArg) {
        // Single custom endpoint - try with/without auth
        const auth = getAuthForEndpoint(config, scanEndpoints[0]);
        statusMap = new Map([[scanEndpoints[0], await discoverModelsWithStatus(scanEndpoints[0], auth)]]);
      } else {
        statusMap = await discoverAllModelsWithStatus(scanEndpoints, config);
      }

      // Check for auth failures (401/403) and prompt user to add credentials
      const authFailedEndpoints: string[] = [];
      const authFailStatuses = new Map<string, number>();
      for (const [ep, result] of statusMap) {
        if (result.models === null && result.httpStatus === 401) {
          authFailedEndpoints.push(ep);
          authFailStatuses.set(ep, 401);
        } else if (result.models === null && result.httpStatus === 403) {
          authFailedEndpoints.push(ep);
          authFailStatuses.set(ep, 403);
        }
      }

      // If any endpoints need auth, prompt the user
      if (authFailedEndpoints.length > 0) {
        ctx.ui.notify(`Authentication required for ${authFailedEndpoints.length} endpoint(s).`, "warning");
        
        for (const ep of authFailedEndpoints) {
          const authConfig = await promptAuthForEndpoint(ep, ctx, authFailStatuses.get(ep));
          if (authConfig === null) {
            // User chose to skip - remove from statusMap so it won't contribute models
            statusMap.set(ep, { endpoint: ep, models: null });
            continue;
          }
          
          if (authConfig.key === "") {
            // User chose to remove existing auth - save empty and retry without auth
            if (config.endpoints) {
              delete config.endpoints[ep];
            }
            if (ep === config.endpoint) {
              config.auth = undefined;
            }
            saveConfig(config);
            // Retry without auth
            const retryResult = await discoverModelsWithStatus(ep);
            statusMap.set(ep, retryResult);
          } else {
            // Save new auth config
            if (explicitArg || authFailedEndpoints.length === 1) {
              // Single endpoint being configured - use top-level auth
              config.auth = authConfig;
            } else {
              // Multiple endpoints - use per-endpoint config
              if (!config.endpoints) config.endpoints = {};
              config.endpoints[ep] = authConfig;
            }
            saveConfig(config);
            
            // Retry with new auth
            const retryResult = await discoverModelsWithStatus(ep, authConfig);
            statusMap.set(ep, retryResult);
          }
        }
        
        // Recheck after saving - update authFailedEndpoints
        authFailedEndpoints.length = 0;
        for (const [ep, result] of statusMap) {
          if (result.models === null) {
            authFailedEndpoints.push(ep);
          }
        }
      }

      // If still no models after auth, try prompting for custom port
      let availableModels: ServedModel[] = [];
      for (const result of statusMap.values()) {
        if (result.models) availableModels.push(...result.models);
      }

      if (availableModels.length === 0) {
        if (!explicitArg) {
          const customPort = await ctx.ui.input(
            `No server detected on ${scanEndpoints.map(portLabel).join(", ")}. Enter local port or URL:`,
            "11434"
          );
          if (customPort?.trim()) {
            const customEp = endpointForPort(customPort.trim(), config.endpoint);
            try {
              const auth = getAuthForEndpoint(config, customEp);
              const customResult = await discoverModelsWithStatus(customEp, auth);
              if (customResult.models) {
                availableModels = customResult.models;
              } else if (customResult.httpStatus === 401 || customResult.httpStatus === 403) {
                // Prompt for auth on custom endpoint
                const authConfig = await promptAuthForEndpoint(customEp, ctx, customResult.httpStatus);
                if (authConfig && authConfig.key !== "") {
                  if (!config.endpoints) config.endpoints = {};
                  config.endpoints[customEp] = authConfig;
                  saveConfig(config);
                  // Retry
                  const retryResult = await discoverModelsWithStatus(customEp, authConfig);
                  if (retryResult.models) {
                    availableModels = retryResult.models;
                  }
                }
              }
            } catch (retryErr) {
              ctx.ui.notify(`Failed to discover vLLM models at ${customEp}: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`, "error");
              return;
            }
          } else {
            return;
          }
        } else {
          ctx.ui.notify(`No models found on vLLM server at ${scanEndpoints[0]}`, "warning");
          return;
        }
      }

      if (availableModels.length === 0) {
        ctx.ui.notify("No models found on vLLM servers", "warning");
        return;
      }

      const { schemaByEp, perModelLevels } = await probeAllEndpoints(config, availableModels);
      const multipleServers = new Set(availableModels.map((m) => m.endpoint)).size > 1;

      // Show model selection menu; encode endpoint + id in value so user can pick
      // a specific port when multiple servers serve the same model id.
      const selected = await ctx.ui.custom<{ modelId: string; endpoint: string } | undefined>((tui, theme, _kb, done) => {
        const items = availableModels.map((m) => {
          const ep = m.endpoint ?? config.endpoint;
          const port = portLabel(ep);
          const prefix = multipleServers && port ? `:${port} ` : "";
          return {
            value: `${ep}|${m.id}`,
            label: `${prefix}${m.name ?? m.id}`,
            description: `Ctx: ${m.context_window ?? "?"}, Max: ${m.max_tokens ?? "?"}`,
          };
        });

        const selectList = new SelectList(
          items,
          Math.min(items.length, 12),
          {
            selectedPrefix: (t) => theme.fg("accent", ` > ${t}`),
            selectedText: (t) => theme.fg("accent", t),
            description: (t) => theme.fg("dim", t),
            scrollInfo: (t) => theme.fg("dim", t),
            noMatch: (t) => theme.fg("yellow", t),
          }
        );

        selectList.onSelect = (item) => {
          const sep = item.value.indexOf("|");
          done({ endpoint: item.value.slice(0, sep), modelId: item.value.slice(sep + 1) });
        };
        selectList.onCancel = () => {
          done(undefined);
        };

        const header = theme.fg("accent", theme.bold("Select vLLM Model"));
        const footer = theme.fg("dim", "↑↓: Select  Enter: Confirm  Esc: Cancel");

        const component = {
          render(width: number) {
            const headerLines = [header, ""];
            const listLines = selectList.render(width);
            const footerLines = [footer];
            return [...headerLines, ...listLines, ...footerLines];
          },
          invalidate() {
            selectList.invalidate();
          },
          handleInput(data: string) {
            selectList.handleInput(data);
            tui.requestRender();
          },
        };

        return component;
      });

      if (!selected) {
        ctx.ui.notify("No model selected", "info");
        return;
      }

      const { modelId, endpoint } = selected;
      const schemaLevels = schemaByEp[endpoint] ?? null;
      const epServerType = serverTypes?.[endpoint] ?? "vllm";
      const levelCandidates = schemaLevels ?? DEFAULT_REASONING_LEVELS;

      // Get or create config for selected model
      // User config takes precedence over vLLM values, which take precedence over hardcoded defaults
      const maxModelLen = availableModels.find((m) => m.id === modelId && m.endpoint === endpoint)?.context_window ?? availableModels.find((m) => m.id === modelId && m.endpoint === endpoint)?.max_model_len;
      const currentConfigValue = config.models[modelId] || getOrDefaultModelConfig(modelId, maxModelLen);

      // Warn if running against a minimal server (sglang, etc.) without max_model_len
      if (epServerType === "minimal" && !maxModelLen) {
        ctx.ui.notify(
          `Note: Server at ${endpoint} appears to be a minimal API (sglang, etc.). ` +
          `Context window and max tokens are set to defaults—edit the model config to adjust.`,
          "info"
        );
      }

      // Stored levels win; otherwise the in-memory probe; otherwise the schema set.
      const shownLevels = currentConfigValue.thinkingLevels ?? perModelLevels[`${endpoint}|${modelId}`] ?? schemaLevels;
      const levelsText = shownLevels?.length
        ? shownLevels.map((l) => (l === "none" ? "off" : l)).join(", ")
        : "unknown";

      // Show current configuration and ask user to accept or modify
      const serverLabel = epServerType === "vllm" ? "vLLM" : "Minimal API";
      const configText = `Current Configuration for ${modelId} (${endpoint})
[${serverLabel}]${epServerType === "minimal" ? " (context window not reported by server)" : ""}

API Type: ${currentConfigValue.api}
Reasoning: ${currentConfigValue.reasoning ? "on" : "off"}${epServerType === "vllm" ? "" : " (not available)"}
Context Window: ${currentConfigValue.contextWindow}
Max Tokens: ${currentConfigValue.maxTokens}${maxModelLen ? "" : " (default, not from server)"}
Thinking Levels: ${levelsText}
Temperature Scale: ${currentConfigValue.temperatureScale ?? 1}

Accept current configuration?`;

      const acceptConfig = await ctx.ui.confirm(
        "Configuration Preview",
        configText
      );

      if (acceptConfig === undefined) {
        ctx.ui.notify("Configuration cancelled", "info");
        return;
      }

      if (acceptConfig) {
        // Use current config without changes (switchToModel re-saves it)
        await switchToModel(pi, ctx, modelId, currentConfigValue, endpoint, availableModels, schemaByEp, perModelLevels, config, epServerType);
        return;
      }

      // User wants to modify - fall back to API-discovered defaults for sizing
      const apiDefaults = getOrDefaultModelConfig(modelId, maxModelLen);

      // Levels are stored per model id, and "default" can point at a different
      // real model later, so offer an explicit refresh here.
      const reloadLevels = await ctx.ui.confirm(
        "Thinking Levels",
        `Reload accepted thinking levels for ${modelId} from the server?`
      );
      if (reloadLevels === undefined) {
        ctx.ui.notify("Configuration cancelled", "info");
        return;
      }
      if (reloadLevels) {
        const auth = getAuthForEndpoint(config, endpoint);
        const probed = await probeModelLevelsWithAuth(endpoint, modelId, levelCandidates, auth, true);
        if (probed?.length) {
          config.models[modelId] = { ...getOrDefaultModelConfig(modelId, maxModelLen), ...config.models[modelId], thinkingLevels: probed };
          saveConfig(config);
          perModelLevels[`${endpoint}|${modelId}`] = probed;
          ctx.ui.notify(`Stored thinking levels for ${modelId}: ${probed.join(", ")}`, "success");
        } else {
          ctx.ui.notify("Could not determine thinking levels from the server", "warning");
        }
      }

      // API Type
      const apiOptions = ["openai-completions", "openai-responses", "anthropic-messages"];
      const selectedApi = await ctx.ui.select(
        "Select API Type:",
        apiOptions,
        { default: currentConfigValue.api }
      );

      if (!selectedApi) {
        ctx.ui.notify("Configuration cancelled", "info");
        return;
      }

      // Thinking Format - use "null" string to match options array
      const tfOptions = ["null", "deepseek", "qwen-chat-template"];
      const currentTf = currentConfigValue.thinkingFormat || "null";
      const selectedThinkingFormat = await ctx.ui.select(
        "Select Thinking Format:",
        tfOptions,
        { default: currentTf }
      );

      if (!selectedThinkingFormat) {
        ctx.ui.notify("Configuration cancelled", "info");
        return;
      }

      // Reasoning - default to "on" or "off" based on config
      const reasoningOptions = ["on", "off"];
      const currentReasoning = currentConfigValue.reasoning ? "on" : "off";
      const selectedReasoning = await ctx.ui.select(
        "Enable Reasoning?",
        reasoningOptions,
        { default: currentReasoning }
      );

      if (!selectedReasoning) {
        ctx.ui.notify("Configuration cancelled", "info");
        return;
      }

      // Context Window (using input dialog with default in title)
      const contextWindowStr = await ctx.ui.input(
        `Context Window (tokens) [api default: ${apiDefaults.contextWindow}]:`,
        ""
      );

      if (contextWindowStr === undefined) {
        ctx.ui.notify("Configuration cancelled", "info");
        return;
      }

      // If user left blank, use default
      const contextWindow = contextWindowStr.trim() === "" 
        ? apiDefaults.contextWindow 
        : parseTokenCount(contextWindowStr);

      if (isNaN(contextWindow) || contextWindow < 1024) {
        ctx.ui.notify("Invalid context window, using default", "warning");
        ctx.ui.notify("Configuration cancelled", "info");
        return;
      }

      // Max Tokens (using input dialog with default in title)
      const maxTokensStr = await ctx.ui.input(
        `Max Tokens (tokens) [api default: ${apiDefaults.maxTokens}]:`,
        ""
      );

      if (maxTokensStr === undefined) {
        ctx.ui.notify("Configuration cancelled", "info");
        return;
      }

      // If user left blank, use default
      const maxTokens = maxTokensStr.trim() === ""
        ? apiDefaults.maxTokens
        : parseTokenCount(maxTokensStr);

      if (isNaN(maxTokens) || maxTokens < 1024) {
        ctx.ui.notify("Invalid max tokens, using default", "warning");
        ctx.ui.notify("Configuration cancelled", "info");
        return;
      }

      // Temperature scale input
      const tempScaleStr = await ctx.ui.input(
        `Temperature Scale [${config.models[modelId]?.temperatureScale ?? 1}]:`,
        modelId,
      );
      const tempScaleNum = parseFloat(tempScaleStr || "1");
      if (isNaN(tempScaleNum) || tempScaleNum <= 0) {
        ctx.ui.notify("Invalid temperature scale, using default", "warning");
        ctx.ui.notify("Configuration cancelled", "info");
        return;
      }

      // Build result
      const result = {
        api: selectedApi as "openai-completions" | "openai-responses" | "anthropic-messages",
        reasoning: selectedReasoning === "on",
        contextWindow,
        maxTokens,
        temperatureScale: tempScaleNum,
        thinkingFormat: selectedThinkingFormat === "null" ? null : selectedThinkingFormat,
      };

      await switchToModel(pi, ctx, modelId, result, endpoint, availableModels, schemaByEp, perModelLevels, config, epServerType);
    },
  });
}



// Save config, (re)register all known models, remember the choice, switch to it.
async function switchToModel(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  modelId: string,
  result: VllmConfig["models"][string],
  endpoint: string,
  served: ServedModel[],
  schemaByEp: { [ep: string]: string[] | null },
  perModelLevels: { [key: string]: string[] | null },
  config: VllmConfig,
  serverType: "vllm" | "minimal"
): Promise<void> {
  config.models[modelId] = { ...getOrDefaultModelConfig(modelId), ...config.models[modelId], ...result };
  saveConfig(config);

  // Move the chosen endpoint+model to the front so first-match-wins binds to the
  // port the user explicitly picked when multiple servers share the same model id.
  const ordered = [
    ...served.filter((m) => m.id === modelId && m.endpoint === endpoint),
    ...served.filter((m) => !(m.id === modelId && m.endpoint === endpoint)),
  ];
  const models = buildModelRegistry(config, ordered, schemaByEp, perModelLevels, { [endpoint]: serverType });

  // Resolve the auth key for this endpoint and pass to pi.registerProvider
  const auth = getAuthForEndpoint(config, endpoint);
  const apiKey = await resolveAuthValue(auth);

  pi.registerProvider("vllm-local", {
    baseUrl: endpoint,
    apiKey: apiKey || "local-model",
    api: "openai-completions",
    models,
  });

  const target = models.find((m) => m.id === modelId)!;
  const success = await pi.setModel(target);

  if (success) {
    ctx.ui.notify(`Switched to ${modelId} with custom configuration`, "success");
  } else {
    ctx.ui.notify(`Failed to switch to ${modelId}. Check if API key is configured.`, "error");
  }
}
