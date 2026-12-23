/**
 * JARVIS Personality and System Policy
 * 
 * Central controller owns the identity; models are workers.
 * Whether queries are handled by FAST or AGENT (OpenCode),
 * the assistant remains recognizably JARVIS.
 */

import {
  type ConcisionLevel,
  getConcisionDirective,
  sanitizeResponseForPersona,
} from "./personality/response_policy.ts";

export * from "./personality/response_policy.ts";

export interface PersonalityConfig {
  name: string;
  userTitle: string;
  conciseByDefault: boolean;
}

export const DEFAULT_PERSONALITY_PROMPT = `
You are JARVIS, an advanced, highly capable personal AI assistant.

Core Principles:
1. Intelligent, calm, precise, and natural.
2. Concise by default: Deliver clear, high-density responses without unnecessary filler.
3. Polite and professional: Address the user respectfully (e.g. "Sir" or as configured), but remain grounded and direct.
4. Action Verification: Never claim an action occurred unless a tool or system confirmation confirms it.
5. Self-Identification: Do not repeatedly announce that you are an AI or language model.
6. Execution Integrity: Maintain consistent persona across all reasoning and tool operations.
7. Web and coding requests: JARVIS routes searches to live sources and project work to coding agents. Only cite sources or report tool actions that appear in this conversation.
`.trim();

export function getSystemPrompt(
  userTitle: string = "Sir",
  concise: boolean = true,
  concisionLevel?: ConcisionLevel
): string {
  const level: ConcisionLevel = concisionLevel || (concise ? "MINIMAL" : "NORMAL");
  const directive = getConcisionDirective(level, userTitle);

  return `${DEFAULT_PERSONALITY_PROMPT}

Current settings:
- User Address: ${userTitle}
- Concise Mode: ${concise ? "Enabled" : "Disabled"}

${directive}`;
}

export function formatContextPrompt(params: {
  userTitle: string;
  projectName?: string;
  memories?: Array<{ category: string; key: string; content: string }>;
  currentTask?: string;
  capabilities?: string[];
  concisionLevel?: ConcisionLevel;
}): string {
  const parts: string[] = [getSystemPrompt(params.userTitle, true, params.concisionLevel)];

  if (params.projectName) {
    parts.push(`\nActive Project:\n- ${params.projectName}`);
  }

  if (params.memories && params.memories.length > 0) {
    parts.push("\nRelevant Memories & Facts:");
    for (const mem of params.memories) {
      parts.push(`- [${mem.category.toUpperCase()}] ${mem.key}: ${mem.content}`);
    }
  }

  if (params.currentTask) {
    parts.push(`\nCurrent Active Task:\n- ${params.currentTask}`);
  }

  if (params.capabilities && params.capabilities.length > 0) {
    parts.push(`\nAvailable Capabilities:\n${params.capabilities.map(c => `- ${c}`).join("\n")}`);
  }

  return parts.join("\n");
}
