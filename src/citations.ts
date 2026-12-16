import type { Obj, Protocol } from "./types.ts";

export interface WebCitation {
  text: string;
  url: string;
}

/** Native web citations only. A source list alone doesn't associate an answer with a source. */
export function webCitations(protocol: Protocol, body: Obj, request?: Obj): { links: WebCitation[]; issues: string[] } {
  const links: WebCitation[] = [];
  const issues: string[] = [];
  const list = (x: unknown): Obj[] => Array.isArray(x) ? x.filter((entry) => entry && typeof entry === "object") : [];
  const filter = list(request?.tools).find((t) => t.type === "web_search" || (typeof t.type === "string" && t.type.startsWith("web_search_preview")) || t.name === "web_search");
  const domains = filter?.filters ?? filter;
  const checkURL = (value: unknown): value is string => {
    if (typeof value !== "string" || !URL.canParse(value) || !/^https?:\/\//i.test(value)) {
      issues.push("web source has no HTTP(S) URL");
      return false;
    }
    const host = new URL(value).hostname.toLowerCase();
    const matches = (domain: unknown) => typeof domain === "string" && (host === domain.toLowerCase() || host.endsWith(`.${domain.toLowerCase()}`));
    if ((Array.isArray(domains?.allowed_domains) && domains.allowed_domains.length > 0 && !domains.allowed_domains.some(matches)) || (Array.isArray(domains?.blocked_domains) && domains.blocked_domains.some(matches))) issues.push(`source outside requested domains: ${host}`);
    return true;
  };
  const rangeOK = (start: number, end: number, length: number) => Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= length;
  const annotations = (text: unknown, entries: unknown, nested: boolean) => {
    const chars = Array.from(typeof text === "string" ? text : "");
    for (const a of list(entries)) {
      if (a.type !== "url_citation") continue;
      const citation = nested ? a.url_citation : a;
      if (!checkURL(citation?.url)) continue;
      if (!rangeOK(citation.start_index, citation.end_index, chars.length)) issues.push("url_citation range outside answer text");
      else links.push({ text: chars.slice(citation.start_index, citation.end_index).join(""), url: citation.url });
    }
  };
  if (protocol === "openai_chat") {
    for (const c of list(body.choices)) annotations(c.message?.content, c.message?.annotations, true);
  } else if (protocol === "openai_responses") {
    const includeSources = Array.isArray(request?.include) && request.include.includes("web_search_call.action.sources");
    const sources = new Set<string>();
    for (const item of list(body.output)) {
      if (item.type === "web_search_call") {
        if (item.status === "failed") issues.push("web_search_call failed");
        if (item.action?.type !== "search") continue;
        if (includeSources && !Array.isArray(item.action.sources)) issues.push("included web_search_call.action.sources missing");
        for (const s of list(item.action.sources)) if ((s.type === "url" || s.url != null) && checkURL(s.url)) sources.add(s.url);
      }
      if (item.type === "message") for (const p of list(item.content)) annotations(p.text, p.annotations, false);
    }
    if (includeSources) for (const c of links) if (!sources.has(c.url)) issues.push(`citation absent from included search sources: ${c.url}`);
  } else if (protocol === "anthropic_messages") {
    const calls = new Set<string>();
    const sources = new Set<string>();
    const blocks = list(body.content);
    let sawToolResult = false;
    for (const b of blocks) {
      if (b.type === "server_tool_use" && b.name === "web_search" && typeof b.id === "string" && b.id) calls.add(b.id);
      if (b.type !== "web_search_tool_result") continue;
      sawToolResult = true;
      if (typeof b.tool_use_id !== "string" || !calls.has(b.tool_use_id)) issues.push("web_search_tool_result has no matching server_tool_use");
      if (b.content?.type === "web_search_tool_result_error") issues.push(`web search failed: ${b.content.error_code}`);
      for (const s of list(b.content)) if (s.type === "web_search_result" && checkURL(s.url)) sources.add(s.url);
    }
    for (const b of blocks) for (const c of list(b.citations)) {
      if (c.type !== "web_search_result_location" || !checkURL(c.url)) continue;
      if (!sawToolResult || !sources.has(c.url)) issues.push(`citation absent from web_search_tool_result: ${c.url}`);
      if (typeof c.cited_text !== "string" || !c.cited_text) issues.push("web citation has no cited_text");
      else links.push({ text: c.cited_text, url: c.url });
    }
  } else {
    for (const c of list(body.candidates)) {
      const gm = c.groundingMetadata ?? c.grounding_metadata;
      const chunks = Array.isArray(gm?.groundingChunks) ? gm.groundingChunks : Array.isArray(gm?.grounding_chunks) ? gm.grounding_chunks : [];
      for (const support of list(gm?.groundingSupports ?? gm?.grounding_supports)) {
        const seg = support.segment;
        const partIndex = seg?.partIndex ?? seg?.part_index ?? 0;
        const text = c.content?.parts?.[partIndex]?.text;
        const bytes = typeof text === "string" ? Buffer.from(text) : undefined;
        const start = seg?.startIndex ?? seg?.start_index ?? 0;
        const end = seg?.endIndex ?? seg?.end_index;
        if (!bytes || !rangeOK(start, end, bytes.length)) { issues.push("grounding segment outside its text part"); continue; }
        const span = bytes.subarray(start, end);
        const quote = span.toString("utf8");
        if (!Buffer.from(quote).equals(span) || (seg.text !== undefined && seg.text !== quote)) { issues.push("grounding segment does not match its UTF-8 byte range"); continue; }
        const chunkIndices = support.groundingChunkIndices ?? support.grounding_chunk_indices;
        for (const i of Array.isArray(chunkIndices) ? chunkIndices : []) {
          if (!Number.isInteger(i) || i < 0 || i >= chunks.length) { issues.push(`invalid groundingChunkIndices entry ${i}`); continue; }
          const web = chunks[i]?.web;
          if (web && checkURL(web.uri)) links.push({ text: quote, url: web.uri });
        }
      }
    }
  }
  return { links, issues };
}
