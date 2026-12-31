/**
 * JARVIS Intent & Complexity Router
 * 
 * Deterministic classification layer:
 * - Sub-50ms execution
 * - Zero LLM overhead for routing decisions
 * - Clean pattern matching and intent evaluation
 */

import { performance } from "node:perf_hooks";

export type ExecutionRoute = "DIRECT" | "SEARCH" | "FAST" | "AGENT";

export interface DirectAction {
  type:
    | "time"
    | "date"
    | "calculator"
    | "volume_set"
    | "volume_get"
    | "volume_mute"
    | "app_open"
    | "app_close"
    | "web_open"
    | "system_info"
    | "media_play_pause"
    | "media_next"
    | "media_prev"
    | "lock_pc"
    | "fs_read"
    | "fs_list";
  payload?: any;
}

export interface RoutingDecision {
  route: ExecutionRoute;
  confidence: number;
  reason: string;
  directAction?: DirectAction;
  searchQuery?: string;
  google?: boolean;
  codingStation?: "antigravity" | "codex" | "opencode" | "deepai-code" | "adcode" | "freebuff";
  reviewOnly?: boolean;
  orchestrate?: boolean;
  researchThenBuild?: boolean;
  latencyMs: number;
}

// Keep the topic's original spelling. Strip only command wording, never arbitrary mentions of Google.
function explicitSearch(raw: string) {
  const request = raw.trim()
    .replace(/^(?:(?:hey[, ]+)?jarvis[, ]+)?(?:(?:hey[, ]+)|(?:please\s+)|(?:(?:can|could|would|will) you\s+)|(?:i (?:want|need) you to\s+))*/i, "")
    .replace(/^use google to (?:look up|find|search(?: for)?)(?=\s|$)|^(?:do|run) (?:a )?google search\b/i, "google")
    .replace(/[?.!]+$/, "").trim();
  if (/^google (?:chrome|drive|docs|maps|sheets|photos) (?:is|was|keeps|won't|doesn't)\b/i.test(request)) return;
  const target = "(?:google|(?:the )?(?:web|internet)|online)";
  const onTarget = "(?:(?:on|in|using|with)\\s+)?" + target;
  const trailing = request.match(new RegExp("^(?:search(?:ing)?(?: for)?|look up|find)\\s+(.+?)\\s+" + onTarget + "$", "i"));
  const leading = request.match(new RegExp("^(?:open google and (?:search|look)|search(?:ing)?(?:\\s+" + onTarget + ")?|look\\s+" + onTarget + "|google(?: search)?|look up|find sources)(?=$|[\\s:])(?:\\s+(?:for|about|on))?[:,\\s]*(.*)$", "i"));
  const suffix = request.match(/^(.+?)[,?!;.]?\s+(?:(?:please |by )?(?:search(?:ing)?|look(?:ing)? (?:it |this )?up)(?: (?:it|this|that))? (?:on|in|using) google|(?:on|using) google)$/i);
  if (!trailing && !leading && !suffix) return;
  // A bare 'search' of a repository belongs to the coding agent.
  if (/^search(?:ing)?\s+(?:this|the|my)\s+(?:repo(?:sitory)?|codebase|project|file)\b/i.test(request)) return;
  const beforeTarget = trailing?.[1];
  const query = (beforeTarget && !/^(?:on|in|with|using)$/i.test(beforeTarget) ? beforeTarget : leading?.[1] ?? suffix?.[1] ?? "").replace(/[, ]+please$/i, "").trim();
  return { query, google: /\bgoogle\b/i.test(request), reason: "Explicit web search prefix" };
}

export const topicRequest = "What would you like me to search for?";

export class Router {
  private agentWeight: number = 0.5;

  public setAgentWeight(weight: number): void {
    this.agentWeight = Math.max(0, Math.min(1, weight));
  }

  public getAgentWeight(): number {
    return this.agentWeight;
  }

  /**
   * Deterministically route a user prompt to one of the 4 execution paths.
   */
  public route(input: string): RoutingDecision {
    const startTime = performance.now();
    const text = input.trim();
    const lower = text.toLowerCase();
    if (/^(?:(?:please )?(?:ask|use|tell|have) antigravity (?:to |for )?|antigravity[:,]\s*)/i.test(text) || /^(?:review|plan|audit)\b.*\bwith antigravity[.!]?$/i.test(text)) {
      const wantsEdit = /\b(?:fix|edit|patch|implement|update|apply|build|refactor|debug|write|create|modify|change)\b/i.test(text)
        && !/\b(?:review|plan|audit|inspect|only)\b/i.test(text.split(/\band\b/i)[0]);
      return {
        route: "AGENT",
        confidence: 1,
        codingStation: "antigravity",
        reviewOnly: !wantsEdit,
        reason: wantsEdit ? "Explicitly assigned to Antigravity (edit mode)" : "Antigravity requested in plan mode",
        latencyMs: performance.now() - startTime,
      };
    }
    if (/^(?:(?:please )?(?:ask|use|tell|have) codex (?:to |for )?|codex[:,]\s*)/i.test(text)) {
      return { route: "AGENT", confidence: 1, codingStation: "codex", reviewOnly: /\b(?:review|audit|plan)\b/i.test(text) && !/\b(?:fix|edit|implement|refactor|write|create)\b/i.test(text), reason: "Explicitly assigned to Codex", latencyMs: performance.now() - startTime };
    }
    if (/^(?:(?:please )?(?:ask|use|tell|have) opencode (?:to |for )?|opencode[:,]\s*)/i.test(text)) {
      return { route: "AGENT", confidence: 1, codingStation: "opencode", reviewOnly: /\b(?:review|audit|plan)\b/i.test(text) && !/\b(?:fix|edit|implement|refactor|write|create)\b/i.test(text), reason: "Explicitly assigned to OpenCode", latencyMs: performance.now() - startTime };
    }
    if (/^(?:(?:please )?(?:ask|use|tell|have) deepai(?: code)? (?:to |for )?|deepai(?: code)?[:,]\s*)/i.test(text)) {
      return { route: "AGENT", confidence: 1, codingStation: "deepai-code", reviewOnly: /\b(?:review|audit|plan)\b/i.test(text) && !/\b(?:fix|edit|implement|refactor|write|create)\b/i.test(text), reason: "Explicitly assigned to DeepAI Code", latencyMs: performance.now() - startTime };
    }
    if (/^(?:(?:please )?(?:ask|use|tell|have|send(?: this)? to) adcode\b|adcode[:,]\s*)/i.test(text)) {
      return { route: "AGENT", confidence: 1, codingStation: "adcode", reason: "ADCode requested (manual-only desktop handoff)", latencyMs: performance.now() - startTime };
    }
    if (/^(?:(?:please )?(?:ask|use|tell|have|send(?: this)? to) freebu(?:ff|dd)\b|freebu(?:ff|dd)[:,]\s*)/i.test(text)) {
      return { route: "AGENT", confidence: 1, codingStation: "freebuff", reason: "Freebuff requested (manual-only desktop handoff)", latencyMs: performance.now() - startTime };
    }
    if (/^(?:orchestrate|coordinate)\b/i.test(text)) {
      return { route: "AGENT", confidence: 0.95, orchestrate: true, reason: "Multi-agent orchestration explicitly requested", latencyMs: performance.now() - startTime };
    }

    // Research -> Build pipeline ("Look up X, then implement/update Y")
    const rtbMatch = text.match(/^(?:please )?(?:look up|research|search(?: the web)? for)\s+(.+?)\s*(?:,\s*|\s+)(?:and\s+)?then\s+(?:implement|build|update|fix|add|write|refactor|create)\b/i);
    if (rtbMatch && rtbMatch[1].trim().length >= 3) {
      return {
        route: "AGENT",
        confidence: 0.92,
        researchThenBuild: true,
        searchQuery: rtbMatch[1].trim(),
        reason: "Research-then-build pipeline requested",
        latencyMs: performance.now() - startTime,
      };
    }

    // 1. DIRECT PATH CHECKS (Deterministic PC & System operations)
    const directAction = this.matchDirectAction(text, lower);
    if (directAction) {
      return {
        route: "DIRECT",
        confidence: 0.98,
        reason: `Matched direct deterministic system command: ${directAction.type}`,
        directAction,
        latencyMs: performance.now() - startTime,
      };
    }

    // 2. SEARCH PATH CHECKS (Fresh real-time / web factual queries)
    const searchMatch = this.matchSearchIntent(text, lower);
    const agentMatch = this.matchAgentIntent(text, lower);
    if (searchMatch && (!agentMatch || searchMatch.reason === "Explicit web search prefix")) {
      return {
        route: "SEARCH",
        confidence: 0.92,
        reason: searchMatch.reason,
        searchQuery: searchMatch.query,
        google: searchMatch.google,
        latencyMs: performance.now() - startTime,
      };
    }

    // 3. AGENT PATH CHECKS (Deep reasoning, coding, repo analysis, multi-step execution)
    if (agentMatch) {
      return {
        route: "AGENT",
        confidence: 0.90,
        reason: agentMatch.reason,
        reviewOnly: agentMatch.reviewOnly,
        latencyMs: performance.now() - startTime,
      };
    }

    // 4. FAST PATH (Default for conversation, simple Q&A, definitions, rewrites)
    return {
      route: "FAST",
      confidence: 0.85,
      reason: "General conversational / explanatory query without complex tooling or live web requirements",
      latencyMs: performance.now() - startTime,
    };
  }

  private matchDirectAction(raw: string, lower: string): DirectAction | null {
    const openGoogle = raw.match(/^(?:(?:can|could|would) you\s+)?(?:please\s+)?open google and (?:search(?: for)?|look up)\s+(.+?)\s*[?!.]?$/i);
    if (openGoogle) return { type: "web_open", payload: { url: "https://www.google.com/search?q=" + encodeURIComponent(openGoogle[1].trim()) } };
    // Time & Date
    if (/^(what('?s| is) the (current )?time\??|what time is it\??|tell me the time)$/i.test(lower)) {
      return { type: "time" };
    }
    if (/^(what('?s| is) (today'?s |the )?date\??|what day is it( today)?\??)$/i.test(lower)) {
      return { type: "date" };
    }

    // Calculator / Math evaluation
    const mathPattern = /^(?:calculate|compute|what('?s| is))\s+([\d\.\s\+\-\*\/\^\(\)\%]+)\??$/i;
    const mathMatch = lower.match(mathPattern);
    if (mathMatch && /[\d]+[\s]*[\+\-\*\/\%][\s]*[\d]+/.test(mathMatch[2])) {
      return { type: "calculator", payload: { expression: mathMatch[2].trim() } };
    }
    // Direct arithmetic expressions: "23 * 8", "100 / 4"
    if (/^[\d\.\s\+\-\*\/\^\(\)]+$/.test(lower) && /[\+\-\*\/]/.test(lower)) {
      return { type: "calculator", payload: { expression: lower.trim() } };
    }

    // Volume control
    const volSetMatch = lower.match(/^(?:set|change|turn)\s+(?:the\s+)?volume\s+(?:to\s+)?(\d{1,3})%?$/i);
    if (volSetMatch) {
      return { type: "volume_set", payload: { level: parseInt(volSetMatch[1], 10) } };
    }
    if (/^(?:what('?s| is) the (current )?volume\??|get volume)$/i.test(lower)) {
      return { type: "volume_get" };
    }
    if (/^(?:mute|unmute|silence)(?:\s+(?:the\s+)?audio|\s+(?:the\s+)?sound|\s+(?:the\s+)?volume)?$/i.test(lower)) {
      return { type: "volume_mute" };
    }

    // Application Launch / Close
    const openAppMatch = lower.match(/^(?:open|launch|start|run)\s+([a-zA-Z0-9_\-\.\s]+)$/i);
    if (openAppMatch && !lower.includes("project") && !lower.includes("repo") && !lower.includes("file") && !lower.includes("test")) {
      const appName = openAppMatch[1].trim();
      // Check if it's a URL
      if (appName.includes(".com") || appName.includes(".org") || appName.includes(".net") || appName.includes(".io") || appName.startsWith("http")) {
        return { type: "web_open", payload: { url: appName } };
      }
      return { type: "app_open", payload: { appName } };
    }

    const closeAppMatch = lower.match(/^(?:close|kill|terminate|quit|exit)\s+([a-zA-Z0-9_\-\.\s]+)$/i);
    if (closeAppMatch && !lower.includes("session") && !lower.includes("window")) {
      return { type: "app_close", payload: { appName: closeAppMatch[1].trim() } };
    }

    // Website launching
    const webMatch = lower.match(/^(?:open|go to|browse to|launch)\s+(https?:\/\/[^\s]+|[a-zA-Z0-9\-]+\.(?:com|org|net|io|edu|gov|dev)[^\s]*)$/i);
    if (webMatch) {
      return { type: "web_open", payload: { url: webMatch[1] } };
    }

    // System Information
    if (/^(?:get |show |display )?(?:system info|system information|specs|pc info|hardware info)$/i.test(lower)) {
      return { type: "system_info" };
    }

    // Media Control
    if (/^(?:play|pause|resume|media play|media pause|toggle playback)$/i.test(lower)) {
      return { type: "media_play_pause" };
    }
    if (/^(?:next track|skip song|next song|next audio)$/i.test(lower)) {
      return { type: "media_next" };
    }
    if (/^(?:previous track|prev song|previous song)$/i.test(lower)) {
      return { type: "media_prev" };
    }

    // PC Lock
    if (/^(?:lock(?: the)? pc|lock screen|lock computer)$/i.test(lower)) {
      return { type: "lock_pc" };
    }

    return null;
  }

  private matchSearchIntent(raw: string, lower: string): { query: string; reason: string; google?: boolean } | null {
    const command = explicitSearch(raw);
    if (command) return command;

    // Temporal freshness queries (latest, current, today, news, update)
    const freshPattern = /\b(latest|current price|stock price|who won|next update|patch notes|release date of|weather (?:in|for|today)|breaking news)\b/i;
    if (freshPattern.test(lower)) {
      return { query: raw.trim(), reason: `Matches fresh factual information pattern (${freshPattern.exec(lower)?.[0]})` };
    }
    if (/\b(?:as of today|currently|current (?:president|ceo|version)|today.s (?:news|forecast|price)|with (?:sources|citations))\b/i.test(lower)) {
      return { query: raw.trim(), reason: "Requires current or sourced information" };
    }

    // Specific driver / version inquiries (e.g., "latest RTX 4050 driver", "current Nvidia driver")
    if (/\b(?:driver|firmware|patch|stock price)\b/i.test(lower) && /\b(?:latest|newest|current|recent)\b/i.test(lower)) {
      return { query: raw.trim(), reason: "Matches latest driver/firmware inquiry" };
    }

    return null;
  }

  private matchAgentIntent(raw: string, lower: string): { reason: string; reviewOnly?: boolean } | null {
    const request = lower.split(/```/)[0];
    const workspace = /\b(?:code|repo(?:sitory)?|workspace|codebase|project|app|patch|changes|diff|module|script|function|class|api|endpoint|migration|implementation|component|files?|dependencies|javascript|python|typescript)\b|\w+\.(?:tsx?|jsx?|py|rs|go|cpp)\b/.test(request);
    const conceptual = /^(?:what (?:is|are|does)|what.s|why (?:is|are)|how (?:does|do))\b/.test(request)
      && !/\b(?:this|my|our|attached|these)\b/.test(request);
    if (conceptual) return null;
    const review = /\b(?:review|audit|inspect|assess|evaluate|plan|outline|analy[sz]e)\b/.test(request)
      || /\bexplain\b.*\b(?:this|my|our|attached|following)\b/.test(request);
    const writes = /(?:^|[.;]\s*|\b(?:and|then|also)\s+)(?:(?:can you|please|now)\s+)*(?:fix|edit|patch|implement|update|apply|build|refactor|debug|run|change|write|commit|deploy)\b/.test(request);
    if (review && workspace && !writes) return { reason: "Review or planning task", reviewOnly: true };
    if (writes && workspace) return { reason: "Coding task with requested changes" };
    if (/^search (?:this|the|my) (?:repo(?:sitory)?|codebase|project|file)\b/i.test(lower)) return { reason: "Workspace search" };
    if (/\b(?:fix|create|build|update|migrate|upgrade|test|inspect|review)\b.*\b(?:repo|repository|codebase|app|application|function|script|endpoint|tests?|component|dependencies|code|\w+\.(?:ts|tsx|js|jsx|py|rs|go|cpp))\b/i.test(lower)) {
      return { reason: "Coding or workspace task" };
    }
    // Coding & Repository Operations
    const codingKeywords = [
      "inspect my project",
      "inspect the project",
      "inspect project",
      "inspect repo",
      "analyze repository",
      "analyze this repo",
      "analyze workspace",
      "analyze this workspace",
      "inspect workspace",
      "debug this",
      "find the bug",
      "fix the bug",
      "run tests",
      "git commit",
      "git status",
      "git diff",
      "refactor",
      "compile",
      "build project",
      "in unreal engine",
      "animation blueprint",
      "write a function",
      "implement",
      "pull request",
      "code review",
      "code audit",
      "audit code",
      "deploy",
      "deploy project",
      "deploy the project",
    ];

    for (const kw of codingKeywords) {
      if (lower.includes(kw)) {
        return { reason: `Contains agent keyword/pattern: "${kw}"` };
      }
    }

    // Multi-step instruction patterns
    if (lower.startsWith("inspect") && (lower.includes("project") || lower.includes("file") || lower.includes("code"))) {
      return { reason: "Multi-step inspection task" };
    }

    if (/\b(?:modify|edit|refactor|rewrite|debug|troubleshoot)\b.*\b(?:code|file|repository|project|script|blueprint)\b/i.test(lower)) {
      return { reason: "Code or project modification task requiring reasoning & tool execution" };
    }

    // Adaptive agent weight: when agentWeight is elevated (> 0.6), route deep analysis & architectural planning to AGENT
    if (this.agentWeight > 0.6) {
      if (/\b(?:architect|deep dive|comprehensive plan|design pattern|step by step plan|system design)\b/i.test(lower)) {
        return { reason: `Triggered by elevated agent weight (${this.agentWeight.toFixed(2)}): complex analytical planning request` };
      }
    }

    return null;
  }
}
