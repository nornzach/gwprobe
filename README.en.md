# gwprobe

English · [中文](README.md)

**A black-box compatibility detector for LLM API gateways and relays.** It answers three questions:

1. Compared with calling the vendor directly, **what does this gateway silently change** in your requests and responses? (tool calls, `json_schema`, streaming events, reasoning fields, error envelopes, usage …)
2. How far do its **size boundaries** differ from the vendor's? (max enum values, max images, max tools, max `stop` sequences … these numbers are provider fingerprints in their own right)
3. **Whose service is it, really?** Is it actually Claude? Anthropic first-party, Bedrock, Vertex or Azure? Is it fronted by LiteLLM, new-api or CLIProxyAPI?

OpenRouter, LiteLLM, new-api / one-api, CLIProxyAPI, sub2api, vLLM, SGLang and llama.cpp each implement "OpenAI-compatible" and "Anthropic-compatible" differently. gwprobe takes no side: it **sends the same requests everywhere and measures the differences**.

Four protocols: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, Gemini generateContent.

## What it has actually found

All of the following were measured locally against three real gateways with DeepSeek as the upstream, and each cause was confirmed from the gateway's upstream-side capture (tested 2026-11; LiteLLM 1.111.0, new-api v1.0.0-rc.51, then-current CLIProxyAPI):

| Finding | How |
|---|---|
| LiteLLM **truncates `stop` to the first 4 entries** before forwarding (client sends 64, upstream receives 4) | `LIM-stop-seqs` boundary search: direct limit is 16, yet through LiteLLM "64 is accepted" — the limit was not raised, the request was altered |
| CLIProxyAPI's Anthropic passthrough route **drops `temperature`** (4.0 sent; the upstream body has no such field) | `LIM-temperature`: direct rejects above 2.0, through it 4.0 is accepted |
| CLIProxyAPI's chat route **rewrites `max_completion_tokens` to `max_tokens`**, hitting the upstream's `max_tokens` ceiling; the other two forward the field unchanged | `LIM-max-tokens` vs `LIM-max-tokens-legacy` give different results |
| An upstream **silently ignores `response_format`** on its Anthropic and Responses routes — a 5000-value enum still returns 200, so status-only checks would conclude "no limit" | `verify: schema_valid` requires the 2xx response to actually satisfy the schema, otherwise the feature is reported as ignored |
| Each gateway has stable response-header fingerprints: `x-litellm-*`, `x-cpa-trace-id`, `x-new-api-version` | `gwprobe profile-from-run` learns a gateway-layer profile from one real run; direct calls correctly yield "no gateway" |

The full write-up (method, data, limitations; Chinese) is in [docs/reports/评测完整性审计与来源识别.md](docs/reports/评测完整性审计与来源识别.md).

## Quick start

Node ≥ 23.6 (runs TypeScript directly, no build step). One runtime dependency: `yaml`.

```bash
git clone https://github.com/nornzach/gwprobe && cd gwprobe
npm install
npm test                       # unit + end-to-end: selfcheck has zero findings, every simulated bad-gateway rewrite is caught
node src/cli.ts selfcheck      # temporary mock upstream, every probe against itself; any finding is a detector false positive
node src/cli.ts list           # list probes
npm run ui                     # web console on http://127.0.0.1:7788 (localhost only)
```

Against real targets:

```bash
cp targets.example.yaml targets.yaml    # fill in base_url and model names
cp .env.example .env                    # fill in keys (local .env only; never on the command line or in git)

# gateway vs vendor: field-by-field comparison
node --env-file=.env src/cli.ts run --target my-gateway --baseline openai --max-cost low

# boundaries + provider attribution (many small requests; cost tier "high")
node --env-file=.env src/cli.ts run --target my-gateway --only LIM,ID- --max-cost high
node src/cli.ts attribute --from out/<result dir> --target my-gateway
```

**Try it without spending anything** (no keys needed):

```bash
node src/cli.ts mock --port 8790 &                       # start the mock upstream
cp targets.mock.example.yaml targets.yaml                # mock impersonates Anthropic first-party / Bedrock / Azure Foundry / OpenAI / Azure OpenAI
node src/cli.ts run --target mock-bedrock-claude,mock-anthropic-1p --only LIM-images-count,LIM-temperature --max-cost high --protocol anthropic_messages

# replay the real measured results shipped in this repo (DeepSeek direct + LiteLLM / CLIProxyAPI / new-api), offline
node src/cli.ts attribute --from examples/results/litellm --target litellm-anth
```

**Your own gateway test bed**: `targets.gateways.example.yaml` matches the Docker gateways in [eval/](eval/) (LiteLLM / CLIProxyAPI / new-api, one shared DeepSeek upstream); steps in [eval/README.md](eval/README.md).

Snapshot the direct baseline once instead of paying for it every run:

```bash
node src/cli.ts baseline --target openai --out baselines/openai
node src/cli.ts run --target my-gateway --baseline-dir baselines/openai
```

## Features

- **582 declarative YAML probes** (232 of them are `spec-gen` field-acceptance probes that only mean something against a direct baseline; the rest are hand-written semantic probes): tool calls (parallel, forced, strict, custom), a `json_schema` keyword matrix, streaming grammar, reasoning controls (effort / budget / vendor dialects), multi-turn agent loops with a tool simulator, built-in / server tools, caching, error handling, and wire-shape probes for Claude Code, Codex, opencode and pi.
- **Three-tier oracle**: static invariants (protocol types, envelopes, stream grammar, usage arithmetic) → field-by-field diff against a direct baseline → mock-upstream journal (what the gateway rewrote, whether reasoning signatures round-trip).
- **Automatic boundary search** (`limit:` probes): grows `${n}` then bisects to the largest accepted value and records the rejection text. Only 400 / 413 / 422 count as rejections; rate limits and connection errors are never read as limits; `verify` stops "feature silently ignored" from being read as "no limit".
- **Provider attribution**: extracts response-id shapes, headers, usage field sets, error wording and boundary values, scores them against profiles (`profiles/*.yaml`) and reports ranking, matched/mismatched evidence, support and coverage. **It says "unknown" when the evidence is insufficient** instead of guessing. Upstream provider and middle layer are judged separately.
- **Completeness audit**: `gwprobe spec-diff` compares the vendors' machine-readable request surfaces (official OpenAI / Anthropic SDK types, Gemini discovery document) against the probes, field by field and enum value by enum value; `spec-gen` generates an acceptance probe for every top-level field, enum value, tool type and `anthropic-beta` header. When a vendor ships something new, re-run and see exactly what is missing.
- **Pluggable**: a new capability is data under `packs/` (probes, capability list, profiles, optionally a `plugin.mjs`) — no core changes.
- **Mock upstream** speaking all four protocols: deterministic edge-case responses, issues and verifies reasoning signatures, simulates caching, and can impersonate `anthropic-1p`, `bedrock-claude`, `azure-openai` … to test the detection machinery itself.
- **Web console**: diff matrix, evidence drawer (redacted request, copy-paste curl, SSE timeline), measured-boundary table, attribution view, history and baselines.
- **Eval image** ([eval/](eval/)): runs the real Claude Code, Codex, opencode and pi in Docker behind a capture proxy, so you can compare what they actually send through different gateways.

## What you can see depends on where you stand

The same defect is visible or invisible depending on your vantage point. `npm run recall` reproduces 58 real defects from the LiteLLM / new-api / sub2api / CLIProxyAPI / OpenRouter issue trackers on a pass-through gateway, asserts every one is caught, and asserts the clean gateway yields zero findings.

| Scenario | What you have | What you can see |
|---|---|---|
| Self-hosted gateway whose upstream channel is gwprobe's mock | the exact request the gateway sent upstream | everything, including silent request rewrites (dropped fields, rewritten ids, injected placeholder text, rewritten `model`) |
| Black-box relay + direct baseline | responses + official responses | stream grammar, tool arguments, finish reasons, usage arithmetic, whether images / system prompts take effect, stream-vs-non-stream consistency, model echo; **not** "request was rewritten but upstream didn't complain" |
| Black-box, no baseline | responses only | static invariants and each probe's own expectations; weakest |

The `JOURNAL_ONLY` and `MOCK_LIMITED` sets in `test/recall.slow.ts` list what each limitation hides.

## Honesty about evidence

- **Nothing unmeasured is presented as a conclusion.** Rules taken from vendor docs and never checked against the real service are `verified: false` (shown as ◌); `profile-from-run` against a real service turns them into measured rules (✔).
- **OpenRouter and sub2api have no measured profile yet**, only a few response-feature rules (mostly weak). The defects their issue trackers expose are in the recall fault catalog, but have not been run against the real services.
- The **measured profiles in this repo cover DeepSeek and three gateways only** (`profiles/measured/`). Profiles for Anthropic first-party / Bedrock / Vertex / Azure / OpenAI / Gemini are documentation hypotheses. If you have access to those services, running the probes and contributing measured profiles is the most valuable contribution.
- "Semantic probes" (with a checkable expectation) and "acceptance probes" (the field is accepted / forwarded, nothing more) are counted separately in `gwprobe coverage`.
- Header fingerprints change between gateway versions, and `spec-diff` matches by name, so it overestimates coverage.

## Extending

```
packs/<name>/
  probes/       probe YAML ($gen generators, limit, http, signals, capability)
  capabilities/ capability inventory
  profiles/     provider profiles
  plugin.mjs    optional: registerGenerator / registerOp
```

```bash
gwprobe packs          # loaded packs
gwprobe lint           # dangling references, signals, profile rules
gwprobe coverage       # capabilities × probes
./specs/fetch.sh && gwprobe spec-diff --openai-sdk specs/openai-sdk-types --gemini specs/gemini.json --anthropic-sdk specs/anthropic-sdk-types
```

More: [guide](docs/guide.md) (Chinese: probe format, oracle logic, pluggable architecture, writing boundary probes), [eval image](eval/README.md), and the research / measurement reports in `docs/reports/`.

## Safety and cost

- Keys live in environment variables or a local `.env` (git-ignored); keys pasted into the console are written to `.env` only and never echoed.
- Boundary probes (`LIM-*`, cost tier `high`) send about twenty small requests each, some with bodies of several MB; the default `--max-cost low` does not run them.
- Agents in the eval image run with permission prompts disabled inside the container; do not mount host directories or real credentials into it.

## License

[MIT](LICENSE)
