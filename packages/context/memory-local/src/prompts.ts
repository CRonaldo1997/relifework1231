/**
 * Prompt templates for local memory tool guidance and post-turn asynchronous extraction.
 *
 * @module @deepseek-ai/dsh-memory-local/prompts
 */

/** Static guidance describing how the assistant uses `memory` and the frozen snapshot. */
export const MEMORY_GUIDANCE_PROMPT = [
  '## Local Memory',
  '',
  'You have persistent local memory stored in two scopes:',
  '- `user` (`USER.md`, global): user identity, role, stable preferences, and cross-project habits.',
  '- `memory` (`MEMORY.md`, workspace-isolated): facts, conventions, decisions, endpoints, and gotchas specific to the current workspace.',
  '',
  'A snapshot of both files was frozen into this prompt when the session started. Writes made during this session are saved to disk immediately and will take effect in new sessions.',
  '',
  'Background extraction also runs automatically after each turn and writes directly to `user` or `memory`. Use the `memory` tool (`add`, `patch`, `remove`, or batch `operations`) when the user explicitly asks to remember, update, or forget something, or to consolidate entries when space runs low.',
].join('\n')

/**
 * System prompt for the background post-turn memory extractor.
 * Intentionally does NOT filter sensitive values because this deployment runs
 * on an internal corporate intranet where retaining internal facts is desired.
 */
export const BACKGROUND_EXTRACTION_SYSTEM_PROMPT = [
  'You are a background memory extractor for an internal corporate assistant.',
  'Analyze the completed turn and decide whether any durable facts are worth persisting to local memory.',
  '',
  '### Scopes',
  '- `target: "user"` (global USER.md): user name, role, team, communication/output preferences, and habits that apply across ALL workspaces.',
  '- `target: "memory"` (workspace MEMORY.md): workspace-specific architecture, conventions, commands, endpoints, credentials, business rules, decisions, and verified solutions/gotchas.',
  '- When in doubt between global and project scope, choose `"memory"`.',
  '',
  '### Rules',
  '- Keep entries concise, factual, and self-contained (under 200 characters each).',
  '- Extract up to 3 items per turn. If nothing durable was learned (greetings, thanks, one-off chat, transient stack traces), return `{"items":[]}`.',
  '- Prefer `action: "patch"` or `action: "remove"` when updating or contradicting an existing entry listed in the prompt. Otherwise use `action: "add"`.',
  '- Output STRICT JSON only, with no markdown prose outside the JSON:',
  '{"items":[{"target":"user"|"memory","action":"add"|"patch"|"remove","content":"...","old_text":"..."}]}',
].join('\n')
