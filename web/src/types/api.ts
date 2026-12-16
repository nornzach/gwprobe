export type Protocol = "openai_chat" | "anthropic_messages" | "openai_responses" | "gemini_generate";

export interface Pricing {
  prompt?: number;
  completions?: number;
  cache_read?: number;
  cache_write?: number;
}

export interface TargetConfig {
  name: string;
  base_url: string;
  protocols: Protocol[];
  models: Partial<Record<Protocol, string>>;
  pricing?: Partial<Record<Protocol, Pricing>>;
  paths?: Partial<Record<Protocol, string>>;
  api_key_env?: string;
  anthropic_version?: string;
  upstream_mock?: { journal_url: string };
  key_set: boolean;
  key_inline?: boolean;
}

export interface ProbeSummary {
  id: string;
  group: string;
  title: string;
  description?: string;
  protocols: Protocol[];
  oracle: string[];
  cost: "zero" | "low" | "high";
  turns: number;
  samples: number;
  mock_only: boolean;
  classify?: string;
  pack?: string;
  scope?: string;
  limit: boolean;
}

export interface PresetItem {
  id: string;
  title: string;
  description: string;
  protocols?: Protocol[];
  probes: string[];
}

export interface AgentEvalMeta {
  title: string;
  protocol: Protocol;
  levels: string[];
}

export interface AgentEvalScenario {
  title: string;
  task: string;
  artifact?: string;
  check?: string;
  turns?: number;
}

export interface ConfigPayload {
  targets: TargetConfig[];
  probes: ProbeSummary[];
  protocols: Protocol[];
  presets: PresetItem[];
  data_dir: string;
  agent_eval?: Record<string, AgentEvalScenario>;
  agent_eval_agents: Record<string, AgentEvalMeta>;
  agent_eval_runtime?: "vm" | "docker";
}

export interface HistoryReportItem {
  name: string;
  started: string;
  finished?: string;
  targets?: string[];
  baseline?: string;
  runs?: number;
  cancelled?: boolean;
  agent_eval?: AgentEvalResult;
}

export interface BaselineItem {
  name: string;
  path: string;
  target: string;
  created?: string;
  from_report?: string;
  runs: number;
}

export interface CostTokens {
  prompt: number;
  completions: number;
  cache_read: number;
  cache_write: number;
}

export interface CostUsd {
  prompt_usd: number;
  completions_usd: number;
  cache_read_usd: number;
  cache_write_usd: number;
  total_usd: number;
}

export interface CostEstimate {
  selfcheck?: boolean;
  priced?: boolean;
  priced_routes?: number;
  unpriced_routes?: number;
  tokens: { low: CostTokens; expected: CostTokens; high: CostTokens };
  usd?: { low: CostUsd; expected: CostUsd; high: CostUsd };
  routes?: {
    phase: "target" | "baseline";
    target: string;
    protocol: Protocol;
    model?: string;
    pricing?: Pricing;
    priced?: boolean;
    tokens: { low: CostTokens; expected: CostTokens; high: CostTokens };
    usd?: { low: CostUsd; expected: CostUsd; high: CostUsd };
  }[];
}

export interface PreviewScope {
  kind: "run" | "selfcheck" | "agent_eval";
  revision: string;
  cost_estimate?: CostEstimate;
  // run / selfcheck
  counts?: { target: number; baseline: number; skipped: number; fixed_requests: number; adaptive_runs: number };
  entries?: {
    id: string;
    title: string;
    group: string;
    description?: string;
    cost: string;
    pack?: string;
    scope?: string;
    protocols: Protocol[];
    target: number;
    baseline: number;
    skipped: number;
  }[];
  routes?: {
    phase: "target" | "baseline";
    name: string;
    url?: string;
    protocol: Protocol;
    model?: string;
    runs: number;
    skipped: number;
    skips: Record<string, number>;
  }[];
  snapshot?: { name: string; matches: number; pairs: number };
  concurrency?: number;
  group_test?: boolean;
  // agent_eval
  protocol?: Protocol;
  agent?: string;
  scenario?: string;
  level?: string;
  task?: AgentEvalScenario;
  target?: { name: string; url?: string; models: Partial<Record<Protocol, string>> };
  runtime?: "vm" | "docker";
}

export interface LiveRunEvent {
  type: "run" | "stage" | "done" | "error";
  phase?: "target" | "baseline";
  index?: number;
  total?: number;
  probe_id?: string;
  target?: string;
  protocol?: Protocol;
  skipped?: string;
  summary?: { statuses: number[]; latency_ms?: number };
  worst?: string;
  verdict?: string;
  counts?: Record<string, number>;
  findings?: { severity: string; label: string; message: string }[];
  message?: string;
  status?: "done" | "cancelled" | "error";
  report?: string;
  final?: { index: number; total: number };
}

export interface WireRow {
  area: string;
  path: string;
  status: "matched" | "mixed" | "different" | "unassessed";
  requirement: string;
  expected: string;
  observed: string;
  impact: string;
  next: string;
  source?: string;
  samples?: { probeId: string; turn: number; twin?: boolean; ok: boolean; detail?: string }[];
}

export interface CapabilityConclusion {
  state: "verified" | "accepted" | "expected" | "difference" | "setup" | "rejected" | "uncertain" | "untested";
  feature: string;
  requirement: string;
  expected: string;
  actual: string;
  basis: string;
  impact: string;
  next: string;
  source?: string;
  count: number;
  index: number;
  examples: { id: string; title: string; turn: number; endpoint?: string }[];
}

export interface RouteMetrics {
  executed: number;
  skipped: number;
  generated: number;
  fixtureIssues: number;
  passed: number;
  expectedRejections: number;
  passInterval?: [number, number];
  verdicts: Record<string, number>;
  scored: number;
  severityRuns: [number, number, number, number];
  unverifiedRejections: number;
  inconclusive: number;
  networkErrors: number;
  http: Record<string, number>;
  latencySamples: number;
  ttfbSamples: number;
  p50: number;
  p95: number;
  ttfb: number;
  streamRuns: number;
  bufferedRuns: number;
  grade: "compatible" | "degraded" | "incompatible" | "unverified" | string;
  coreExecuted: number;
  coreVerifiable: number;
  corePassed: number;
  coreExpected: number;
  coreDifferences: number;
  coreOptional: number;
  coreRejected: number;
  coreS1: number;
  coreS2: number;
  corePositiveScored: number;
  corePositiveRate: number;
  coreCoverageRate: number;
  edgeExecuted: number;
  edgeDifferences: number;
  gateFailed: string[];
  gateRejected: string[];
}

export interface CustomerRoute {
  target: string;
  model?: string;
  protocol: Protocol;
  name: string;
  endpoint: string;
  addresses: string[];
  access: string;
  evidence: string;
  source: string;
  structures: WireRow[];
  capabilities: CapabilityConclusion[];
  cost?: {
    target: string;
    protocol: Protocol;
    model?: string;
    tokens: CostTokens;
    usd?: CostUsd;
    priced?: boolean;
  };
  metrics?: RouteMetrics;
  cases: Record<string, { state: string; turn?: number; observation?: string }>;
}

export interface CaseEntry {
  id: string;
  title: string;
  group?: string;
  target: string;
  protocol: Protocol;
  model?: string;
  verdict: string;
  label: string;
  layer?: "core" | "edge" | "platform" | "auto";
  skipped?: boolean;
  generated?: boolean;
  buffered?: boolean;
  endpoint?: string;
  statuses?: number[];
  times?: number[];
  ttfb?: number[];
  feature?: string;
  notes?: string[];
  latency_ms?: number;
  ttfb_ms?: number;
  summary?: string;
  findings?: { severity: string; label: string; tier: string; message: string }[];
  wire?: { rule: number; ok: boolean; turn: number; twin?: boolean; detail?: string }[];
  capabilities?: number[];
}

export interface CustomerCluster {
  severity: "S1" | "S2" | "S3" | "S4";
  layer: "core" | "edge" | "platform" | "auto";
  label: string;
  tier: string;
  target: string;
  protocol: Protocol;
  feature: string;
  count: number;
  probes: string[];
}

export interface CustomerAgent {
  target: string;
  name: string;
  result: string;
  explanation: string;
  next: string;
  probes?: string[];
  protocols?: Protocol[];
  variantSummary?: string;
}

export interface CustomerReport {
  summary: string[];
  routes: CustomerRoute[];
  casebook: CaseEntry[];
  clusters?: CustomerCluster[];
  evidence: Record<string, unknown>;
  cost?: {
    tokens: CostTokens;
    usd: CostUsd;
    priced_routes: number;
    unpriced_routes: number;
    routes: CustomerRoute["cost"][];
  };
  period?: { start: number; end: number };
  agents: CustomerAgent[];
  severity: { code: string; meaning: string }[];
  limitations: string[];
}

export interface AgentEvalResult {
  kind: "agent_eval";
  agent: string;
  protocol?: Protocol;
  scenario: string;
  level?: string;
  target: string;
  model?: string;
  version?: string;
  package?: string;
  runtime?: "vm" | "docker";
  status: "passed" | "failed" | string;
  exit_code?: number | null;
  timed_out?: boolean;
  duration_ms?: number;
  started: string;
  finished?: string;
  requests?: { method: string; path?: string; url?: string; status: number }[];
  check?: { pass?: boolean; detail?: string };
  artifact?: unknown;
  diagnostic?: string;
  turns?: { turn: number; exit_code?: number; timed_out?: boolean; duration_ms: number }[];
  telemetry?: {
    turns_executed?: number;
    tool_calls_total: number;
    max_parallel_tool_calls: number;
    distinct_tools?: string[];
    thinking_params?: string[];
    reasoning_tokens: number;
    reasoning_chars: number;
  };
}

export interface ReportOverviewPayload {
  kind?: "agent_eval";
  started: string;
  finished?: string;
  targets: string[];
  cancelled?: boolean;
  insights?: {
    customer_report: CustomerReport;
    stats?: unknown[];
    readiness?: unknown[];
    customer_html: string;
    ledger?: {
      execution_mode: string;
      group_test_saved_requests?: number;
      http_requests: number;
      input_tokens: number;
      output_tokens: number;
      cached_tokens: number;
      cache_write_tokens?: number;
      samples_max: number;
      probes_digest?: string;
      cost?: CustomerReport["cost"];
    };
    credibility?: {
      executed_runs: number;
      skipped_runs: number;
      has_baseline?: boolean;
      baseline_name?: string;
    };
    attribution?: Record<string, AttributionEntry>;
    gateway?: Record<string, AttributionEntry>;
    limits?: {
      probe_id: string;
      title: string;
      cells: { target: string; protocol: Protocol; display: string }[];
    }[];
  };
  // Agent eval fields when kind === "agent_eval"
  agent?: string;
  protocol?: Protocol;
  scenario?: string;
  level?: string;
  target?: string;
  model?: string;
  version?: string;
  package?: string;
  runtime?: "vm" | "docker";
  status?: string;
  exit_code?: number | null;
  timed_out?: boolean;
  duration_ms?: number;
  requests?: { method: string; path?: string; url?: string; status: number }[];
  check?: { pass?: boolean; detail?: string };
  artifact?: unknown;
  diagnostic?: string;
  turns?: { turn: number; exit_code?: number; timed_out?: boolean; duration_ms: number }[];
  telemetry?: AgentEvalResult["telemetry"];
}

export interface AttributionEntry {
  confidence: string;
  best?: {
    id: string;
    title: string;
    matched: { probes?: string[] }[];
    mismatched?: { probes?: string[] }[];
    unverified_matched?: number;
  };
  closest?: { id: string };
  ranked?: { id: string; support: number; coverage: number; excluded?: string }[];
}

export interface EvidencePayload {
  run: {
    probe_id: string;
    target: string;
    protocol: Protocol;
    model?: string;
    skipped?: string;
    limit?: {
      var?: string;
      bounded?: string;
      status?: string;
      value?: number;
      first_reject?: number;
      crashed_at?: number;
      crash_status?: number;
      low?: number;
      high?: number;
      trials?: { n?: number; value?: number; status?: number; verdict?: "ok" | "reject" | "inconclusive"; pass?: boolean; message?: string; detail?: string }[];
    };
    turns?: {
      exchange?: {
        method?: string;
        url?: string;
        status: number;
        latency_ms: number;
        ttfb_ms: number;
        headers?: Record<string, unknown>;
        request_headers?: Record<string, unknown>;
        request_body?: unknown;
        json?: unknown;
        raw?: string;
        error?: string;
        events?: { t: number; event?: string; data: unknown }[];
      };
      ir?: {
        ok?: boolean;
        finish?: string;
        finish_raw?: string;
        reasoning_field?: string;
        reasoning_present?: boolean;
        error?: { type?: string; code?: string; message?: string; envelope?: string };
        tool_calls?: { id?: string; item_id?: string; name?: string; arguments_type?: string; arguments_raw?: unknown; arguments_valid?: boolean }[];
        usage?: unknown;
        body?: unknown;
        stream?: {
          grammar?: string;
          violations?: string[];
          warnings?: string[];
          timing?: { ttfb_ms: number; ttfb_ratio: number; total_ms: number; span_ms: number; span_ratio: number; max_gap_ms: number; tail_burst_ratio: number };
        };
      };
    }[];
    twin?: EvidencePayload["run"]["turns"] extends (infer T)[] ? T : never;
  };
  probe?: { id: string; title?: string; description?: string; http?: { method?: string; path?: string }; raw?: unknown; agent?: unknown; followup?: unknown };
  findings: { severity: string; label: string; message: string; tier?: string }[];
  review?: { verdict: string; summary?: { source?: string; actual?: string } };
  walkthrough?: {
    verdict: string;
    purpose?: string;
    policy?: string;
    reason?: string;
    impact?: string;
    next?: string;
    turns?: {
      kind?: string;
      turn: number;
      sample?: number;
      label?: string;
      expectedRequest?: string;
      actualRequest?: string;
      expectedResponse?: string;
      actualResponse?: string;
      reason?: string;
    }[];
  };
}
