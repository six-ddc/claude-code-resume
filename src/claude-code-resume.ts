#!/usr/bin/env bun
// ccresume (claude-code-resume) — fzf-style picker for local agent sessions
//
// ccresume options:
//   --no-transcript        skip transcript-body indexing (faster, metadata only)
//   --agent <list>         agent(s) to scan (all|claude|codex|gemini|agy)
//   --cwd[=PATH]           only sessions started in PATH (default: cwd)
//   --action <kind>        what to do with the selection
//                          (id|path|cwd|both|resume|copy)
//   --dump                 print the tree TSV fed to fzf, then exit
//   --version              print version
//   -h, --help             show help
//
// Unknown flags pass through to fzf. FZF_DEFAULT_OPTS is respected.
//
// Self-dispatches into internal subcommands for fzf reload, tree enter,
// preview rendering, preview layout, clipboard copy, and preview mode
// toggling. Internal — don't invoke directly.

import { mkdir, readFile, readdir, stat, unlink } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { argv, exit, platform, stdout } from 'node:process'
import { parseArgs as nodeParseArgs } from 'node:util'
import { Database } from 'bun:sqlite'

export const VERSION = '0.3.0'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PROJECTS_ROOT = join(homedir(), '.claude', 'projects')
const CODEX_SESSIONS_ROOT = join(homedir(), '.codex', 'sessions')
const CODEX_STATE_DB = join(homedir(), '.codex', 'state_5.sqlite')
const CODEX_SESSION_INDEX = join(homedir(), '.codex', 'session_index.jsonl')
const GEMINI_ROOT = join(homedir(), '.gemini')
const GEMINI_TMP_ROOT = join(GEMINI_ROOT, 'tmp')
const AGY_ROOT = join(GEMINI_ROOT, 'antigravity-cli')
const AGY_SUMMARIES_DB = join(AGY_ROOT, 'conversation_summaries.db')
const AGY_CONVERSATIONS_ROOT = join(AGY_ROOT, 'conversations')
const AGY_BRAIN_ROOT = join(AGY_ROOT, 'brain')
const AGY_LAST_CONVERSATIONS = join(AGY_ROOT, 'cache', 'last_conversations.json')
const AGY_HISTORY = join(AGY_ROOT, 'history.jsonl')
const PARSE_CONCURRENCY = 32
const MAX_SEARCH_BODY = 200_000
const PREVIEW_MAX_BODY = 500_000
const TREE_STATE_VERSION = 1
const DEFAULT_DIR_LIMIT = 10
const DIR_LIMIT_STEP = 10
const PREVIEW_RIGHT = 'right,60%,wrap'
const PREVIEW_DOWN = 'down,67%,wrap'

export type AgentKind = 'claude' | 'codex' | 'gemini' | 'agy'
const AGENT_KINDS = ['claude', 'codex', 'gemini', 'agy'] as const
const DEFAULT_AGENTS: AgentKind[] = [...AGENT_KINDS]
const AGENT_LABEL: Record<AgentKind, string> = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  agy: 'agy',
}

const userArgs = argv.slice(2)
// Compiled binary mode: Bun's --compile substitutes argv[1] with a
// /$bunfs/ virtual-fs path but keeps the offset; user args still start
// at argv[2]. process.execPath is the real installed binary path.
const isCompiledBinary = argv[1]?.startsWith('/$bunfs/') ?? false
const SELF_INVOCATION = isCompiledBinary
  ? JSON.stringify(process.execPath)
  : `${JSON.stringify(process.execPath)} ${JSON.stringify(resolve(argv[1]!))}`

// ── cwd encoding ─────────────────────────────────────────────────────────────
// Matches Claude Code's src/utils/cachePaths.ts sanitizePath(): every
// non-alphanumeric byte → '-'. Brittle link; tests/ has fixtures to
// catch drift.
export function encodeCwd(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-')
}

// ── JSONL parsing ────────────────────────────────────────────────────────────
export type Entry = { type?: string; [k: string]: unknown }

// Reads the file once and returns parsed lines. The previous "iter" API
// was misleading — it always read the whole buffer up front. Returning
// the array lets callers iterate multiple times without re-reading.
export async function readAllEntries(path: string): Promise<Entry[]> {
  const buf = await readFile(path, 'utf8')
  const out: Entry[] = []
  let start = buf.charCodeAt(0) === 0xfeff ? 1 : 0
  while (start < buf.length) {
    let end = buf.indexOf('\n', start)
    if (end === -1) end = buf.length
    const line = buf.slice(start, end).trim()
    start = end + 1
    if (!line) continue
    try {
      out.push(JSON.parse(line) as Entry)
    } catch {
      // skip malformed line
    }
  }
  return out
}

// XML-like <tag>…</tag>. Lowercase-only so JSX/HTML in user prose
// ("fix the <Button>", "<!DOCTYPE html>") passes through. Non-greedy
// with backref close-tag.
const XML_TAG_BLOCK_PATTERN = /<([a-z][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>\n?/g

// Strip display tags. If `allowEmpty=false` (default), returns the
// original on a fully-tagged input (better to show something than
// blank). If `allowEmpty=true`, returns '' — used to detect "this
// message is just a slash-command wrapper, skip it".
export function stripDisplayTags(text: string, allowEmpty = false): string {
  const result = text.replace(XML_TAG_BLOCK_PATTERN, '').trim()
  if (result) return result
  return allowEmpty ? '' : text
}

// Tags whose blocks really are UI chrome, not prompt text. Prompts made
// only of these stay hidden (a bare `/compact` run isn't a session worth
// listing), matching the resume picker.
const CHROME_TAGS = new Set([
  'command-name',
  'command-message',
  'command-args',
  'command-contents',
  'local-command-stdout',
  'local-command-stderr',
  'system-reminder',
  'tick',
])

// Fallback for prompts that are ENTIRELY wrapped in unknown envelope
// tags — e.g. veeclaw forwards chat messages as
// `<message sender=… role=…>你好</message>`. stripDisplayTags() drops the
// whole block, which reads as "no prompt" and hides the session. Here we
// unwrap non-chrome tags and keep their inner text instead.
export function unwrapPromptEnvelopes(text: string): string {
  const out: string[] = []
  const re = /<([a-z][\w-]*)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (CHROME_TAGS.has(m[1]!)) continue
    const inner = stripDisplayTags(m[2]!, true) || unwrapPromptEnvelopes(m[2]!)
    if (inner) out.push(inner)
  }
  return out.join(' ').trim()
}

function extractMessageText(entry: Entry): string {
  const msg = entry.message
  if (!msg || typeof msg !== 'object') return ''
  const c = (msg as Record<string, unknown>).content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c
      .map(b => {
        if (typeof b === 'string') return b
        if (b && typeof b === 'object') {
          const o = b as Record<string, unknown>
          if (typeof o.text === 'string') return o.text
          if (o.type === 'thinking' && typeof o.thinking === 'string') return o.thinking
        }
        return ''
      })
      .filter(Boolean)
      .join(' ')
  }
  return ''
}

export type TranscriptRole = 'user' | 'assistant' | 'info'

export type TranscriptMessage = {
  role: TranscriptRole
  text: string
  timestamp?: string
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

function stringValue(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function parseTimeMs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) {
    // Codex/Gemini sqlite fields are sometimes seconds, sometimes ms.
    return v > 10_000_000_000 ? v : v * 1000
  }
  if (typeof v === 'string') {
    const normalized = v.trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/, '$1T$2')
    const ts = Date.parse(normalized)
    return Number.isNaN(ts) ? 0 : ts
  }
  return 0
}

function newestTimestamp(messages: TranscriptMessage[], fallback: number): number {
  return messages.reduce((max, m) => Math.max(max, parseTimeMs(m.timestamp)), fallback)
}

function compactText(text: string, limit = 200): string {
  let s = (stripDisplayTags(text, true) || unwrapPromptEnvelopes(text) || text)
    .replace(/\s+/g, ' ')
    .trim()
  if (s.length > limit) s = s.slice(0, limit).trim() + '…'
  return s
}

function firstUserText(messages: TranscriptMessage[]): string {
  for (const m of messages) {
    if (m.role !== 'user') continue
    const s = compactText(m.text)
    if (s) return s
  }
  return ''
}

function transcriptBody(messages: TranscriptMessage[]): string {
  return messages
    .map(m => m.text)
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .slice(0, MAX_SEARCH_BODY)
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(part => {
      if (typeof part === 'string') return part
      if (!isRecord(part)) return ''
      if (typeof part.text === 'string') return part.text
      if (typeof part.input_text === 'string') return part.input_text
      if (typeof part.output_text === 'string') return part.output_text
      if (typeof part.thinking === 'string') return part.thinking
      if (typeof part.content === 'string') return part.content
      if (isRecord(part.functionResponse)) {
        const response = part.functionResponse.response
        if (isRecord(response)) return stringValue(response.output) || stringValue(response.error)
      }
      return ''
    })
    .filter(Boolean)
    .join(' ')
}

function claudeMessagesFromEntries(entries: Entry[]): TranscriptMessage[] {
  const out: TranscriptMessage[] = []
  for (const e of entries) {
    if (e.type !== 'user' && e.type !== 'assistant') continue
    const text = extractMessageText(e)
    if (!text) continue
    out.push({
      role: e.type === 'user' ? 'user' : 'assistant',
      text,
      timestamp: typeof e.timestamp === 'string' ? e.timestamp : undefined,
    })
  }
  return out
}

// ── session → row ────────────────────────────────────────────────────────────
export type SessionRow = {
  agent: AgentKind
  agentLabel: string
  sessionId: string
  path: string
  lastActivity: number
  created: number
  size: number
  title: string
  branch: string
  cwd: string
  tag: string
  summary: string
  firstPrompt: string
  customTitle: string
  agentName: string
  agentSetting: string
  teamName: string
  messageCount: number
  isSidechain: boolean
  isAutonomous: boolean
  prNumber: number
  prUrl: string
  prRepository: string
  body: string
}

export function buildRow(entries: Entry[], path: string, st: Pick<Stats, 'mtimeMs' | 'birthtimeMs' | 'size'>, includeBody: boolean): SessionRow {
  const sessionId = basename(path, '.jsonl')
  let branch = ''
  let cwd = ''
  let teamName = ''
  let agentSetting = ''
  let tag = ''
  let summary = ''
  let firstPromptRaw = ''
  let customTitle = ''
  let aiTitle = ''
  let agentName = ''
  let lastPrompt = ''
  let firstUserMsg = ''
  let messageCount = 0
  let isSidechain = false
  let body = ''
  let prNumber = 0
  let prUrl = ''
  let prRepository = ''
  let lastTs = 0

  for (const e of entries) {
    const t = e.type
    // Track the newest entry timestamp (any type) for sort + age display.
    // Lines are append-ordered, but taking the max also shrugs off the
    // occasional out-of-order sidechain/agent entry.
    if (typeof e.timestamp === 'string') {
      const ts = Date.parse(e.timestamp)
      if (!Number.isNaN(ts) && ts > lastTs) lastTs = ts
    }
    if (t === 'user' || t === 'assistant') {
      messageCount++
      if (e.isSidechain) isSidechain = true
      if (!firstUserMsg && t === 'user' && !e.isMeta && !e.isCompactSummary) {
        const txt = extractMessageText(e)
        if (txt) {
          // Mirror the resume picker's filter: messages whose entire
          // body is display-tag wrappers (e.g.
          // `<command-name>/foo</command-name>`) aren't real prompts.
          // Prompts fully wrapped in non-chrome envelope tags (veeclaw's
          // `<message …>…</message>`) fall back to their inner text.
          const stripped = stripDisplayTags(txt, true) || unwrapPromptEnvelopes(txt)
          if (stripped) {
            firstPromptRaw = txt
            // Source extractFirstPrompt: \n → space, cap at 200 with
            // ellipsis (sessionStorage.ts:1729).
            let s = stripped.replace(/\n/g, ' ').trim()
            if (s.length > 200) s = s.slice(0, 200).trim() + '…'
            firstUserMsg = s
          }
        }
      }
      if (typeof e.gitBranch === 'string' && !branch) branch = e.gitBranch
      if (typeof e.cwd === 'string' && !cwd) cwd = e.cwd
      if (typeof e.teamName === 'string' && !teamName) teamName = e.teamName
      if (includeBody && body.length < MAX_SEARCH_BODY) {
        const txt = extractMessageText(e)
        if (txt) body += ' ' + txt.replace(/\s+/g, ' ')
      }
    } else if (t === 'summary' && typeof e.summary === 'string') summary = e.summary
    else if (t === 'custom-title' && typeof e.customTitle === 'string') customTitle = e.customTitle
    else if (t === 'ai-title' && typeof e.aiTitle === 'string') aiTitle = e.aiTitle
    else if (t === 'tag' && typeof e.tag === 'string') tag = e.tag
    else if (t === 'last-prompt' && typeof e.lastPrompt === 'string') lastPrompt = e.lastPrompt
    else if (t === 'agent-name' && typeof e.agentName === 'string') agentName = e.agentName
    else if (t === 'agent-setting' && typeof e.agentSetting === 'string') agentSetting = e.agentSetting
    else if (t === 'pr-link') {
      // Last pr-link wins (mirrors source's currentSession* overwrite).
      if (typeof e.prNumber === 'number') prNumber = e.prNumber
      if (typeof e.prUrl === 'string') prUrl = e.prUrl
      if (typeof e.prRepository === 'string') prRepository = e.prRepository
    }
  }

  const firstPrompt = lastPrompt || firstUserMsg || ''
  // Autonomous sessions start with <tick>...</tick> auto-prompts
  // (TICK_TAG in src/constants/xml.ts). Source: log.ts:35.
  const isAutonomous =
    firstPromptRaw.startsWith('<tick>') || lastPrompt.startsWith('<tick>')

  let title =
    agentName ||
    customTitle ||
    aiTitle ||
    summary ||
    firstPrompt ||
    (isAutonomous ? 'Autonomous session' : '') ||
    sessionId.slice(0, 8)
  title = (stripDisplayTags(title, true) || unwrapPromptEnvelopes(title) || title)
    .replace(/\s+/g, ' ')
    .trim()

  if (body.length > MAX_SEARCH_BODY) body = body.slice(0, MAX_SEARCH_BODY)

  return {
    agent: 'claude',
    agentLabel: AGENT_LABEL.claude,
    sessionId,
    path,
    // Newest message timestamp; fall back to file mtime for sessions
    // whose entries carry no parseable timestamp.
    lastActivity: lastTs || st.mtimeMs,
    created: st.birthtimeMs,
    size: st.size,
    title,
    branch,
    cwd,
    tag,
    summary,
    firstPrompt,
    customTitle,
    agentName,
    agentSetting,
    teamName,
    messageCount,
    isSidechain,
    isAutonomous,
    prNumber,
    prUrl,
    prRepository,
    body,
  }
}

function extractUuid(text: string): string {
  return text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0] || ''
}

function fileId(path: string): string {
  return extractUuid(basename(path)) || basename(path).replace(/\.(jsonl|json|db|pb)$/i, '')
}

export type CodexThreadMeta = {
  title?: string
  cwd?: string
  branch?: string
  updatedAt?: number
  createdAt?: number
  firstUserMessage?: string
  preview?: string
  model?: string
}

function readSqliteRows<T extends Record<string, unknown>>(dbPath: string, sql: string): T[] {
  try {
    const db = new Database(dbPath, { readonly: true })
    try {
      return db.query(sql).all() as T[]
    } finally {
      db.close()
    }
  } catch {
    return []
  }
}

async function readCodexThreadIndex(): Promise<Map<string, CodexThreadMeta>> {
  const out = new Map<string, CodexThreadMeta>()

  for (const r of readSqliteRows<Record<string, unknown>>(
    CODEX_STATE_DB,
    `select id, title, cwd, git_branch, updated_at, updated_at_ms, created_at, created_at_ms,
            first_user_message, preview, model, rollout_path
       from threads
      where archived = 0`,
  )) {
    const id = stringValue(r.id)
    if (!id) continue
    const meta: CodexThreadMeta = {
      title: stringValue(r.title),
      cwd: stringValue(r.cwd),
      branch: stringValue(r.git_branch),
      updatedAt: parseTimeMs(r.updated_at_ms) || parseTimeMs(r.updated_at),
      createdAt: parseTimeMs(r.created_at_ms) || parseTimeMs(r.created_at),
      firstUserMessage: stringValue(r.first_user_message),
      preview: stringValue(r.preview),
      model: stringValue(r.model),
    }
    out.set(id, meta)
    const rolloutPath = stringValue(r.rollout_path)
    if (rolloutPath) out.set(rolloutPath, meta)
  }

  try {
    const entries = await readAllEntries(CODEX_SESSION_INDEX)
    for (const e of entries) {
      const id = stringValue(e.id)
      if (!id) continue
      const prev = out.get(id) || {}
      out.set(id, {
        ...prev,
        title: prev.title || stringValue(e.thread_name),
        updatedAt: prev.updatedAt || parseTimeMs(e.updated_at),
      })
    }
  } catch {}

  return out
}

function extractCodexPayloadText(payload: Record<string, unknown>): string {
  return (
    stringValue(payload.message) ||
    stringValue(payload.text) ||
    textFromContent(payload.content)
  )
}

function codexMessagesFromEntries(entries: Entry[]): TranscriptMessage[] {
  const events: TranscriptMessage[] = []
  const fallback: TranscriptMessage[] = []

  for (const e of entries) {
    if (!isRecord(e.payload)) continue
    const payload = e.payload
    const ts = typeof e.timestamp === 'string' ? e.timestamp : undefined

    if (e.type === 'event_msg') {
      const eventType = stringValue(payload.type)
      if (eventType === 'user_message') {
        const text = extractCodexPayloadText(payload)
        if (text) events.push({ role: 'user', text, timestamp: ts })
      } else if (eventType === 'agent_message') {
        const text = extractCodexPayloadText(payload)
        if (text) events.push({ role: 'assistant', text, timestamp: ts })
      }
      continue
    }

    if (e.type === 'response_item' && payload.type === 'message') {
      const role = payload.role === 'user'
        ? 'user'
        : payload.role === 'assistant'
          ? 'assistant'
          : null
      if (!role) continue
      const text = textFromContent(payload.content)
      if (text) fallback.push({ role, text, timestamp: ts })
    }
  }

  return events.length ? events : fallback
}

function codexSessionMeta(entries: Entry[]): Record<string, unknown> {
  for (const e of entries) {
    if (e.type === 'session_meta' && isRecord(e.payload)) return e.payload
  }
  return {}
}

function codexTurnContext(entries: Entry[]): Record<string, unknown> {
  for (const e of entries) {
    if (e.type === 'turn_context' && isRecord(e.payload)) return e.payload
  }
  return {}
}

function gitBranchFromMeta(v: unknown): string {
  if (!isRecord(v)) return ''
  return (
    stringValue(v.branch) ||
    stringValue(v.current_branch) ||
    stringValue(v.git_branch)
  )
}

export function buildCodexRow(
  entries: Entry[],
  path: string,
  st: Pick<Stats, 'mtimeMs' | 'birthtimeMs' | 'size'>,
  includeBody: boolean,
  index: Map<string, CodexThreadMeta>,
): SessionRow {
  const meta = codexSessionMeta(entries)
  const ctx = codexTurnContext(entries)
  const sessionId = stringValue(meta.id) || fileId(path)
  const indexed = index.get(sessionId) || index.get(path) || {}
  const messages = codexMessagesFromEntries(entries)
  const firstPrompt = compactText(indexed.firstUserMessage || firstUserText(messages))
  const title = compactText(indexed.title || indexed.preview || firstPrompt || sessionId.slice(0, 8))
  const cwd = indexed.cwd || stringValue(meta.cwd) || stringValue(ctx.cwd)
  const branch = indexed.branch || gitBranchFromMeta(meta.git)
  const lastActivity = Math.max(
    newestTimestamp(messages, st.mtimeMs),
    indexed.updatedAt || 0,
  )
  return {
    agent: 'codex',
    agentLabel: AGENT_LABEL.codex,
    sessionId,
    path,
    lastActivity,
    created: indexed.createdAt || parseTimeMs(meta.timestamp) || st.birthtimeMs,
    size: st.size,
    title,
    branch,
    cwd,
    tag: '',
    summary: indexed.preview || '',
    firstPrompt,
    customTitle: indexed.title || '',
    agentName: '',
    agentSetting: indexed.model || stringValue(ctx.model),
    teamName: '',
    messageCount: messages.filter(m => m.role === 'user' || m.role === 'assistant').length,
    isSidechain: false,
    isAutonomous: false,
    prNumber: 0,
    prUrl: '',
    prRepository: '',
    body: includeBody ? transcriptBody(messages) : '',
  }
}

export type GeminiChat = {
  meta: Record<string, unknown>
  messages: TranscriptMessage[]
}

function extractGeminiContent(content: unknown, displayContent?: unknown): string {
  const display = textFromContent(displayContent)
  return display || textFromContent(content) || stringValue(content)
}

function geminiMessageFromRecord(rec: Record<string, unknown>): TranscriptMessage | null {
  const type = stringValue(rec.type)
  const timestamp = stringValue(rec.timestamp) || undefined
  if (type === 'user') {
    const text = extractGeminiContent(rec.content, rec.displayContent)
    return text ? { role: 'user', text, timestamp } : null
  }
  if (type === 'gemini' || type === 'assistant' || type === 'model') {
    const textParts = [
      extractGeminiContent(rec.content),
      Array.isArray(rec.thoughts)
        ? rec.thoughts
            .map(t => isRecord(t) ? [stringValue(t.subject), stringValue(t.description)].filter(Boolean).join(': ') : '')
            .filter(Boolean)
            .join('\n')
        : '',
      Array.isArray(rec.toolCalls)
        ? rec.toolCalls
            .map(call => {
              if (!isRecord(call)) return ''
              const name = stringValue(call.displayName) || stringValue(call.name)
              const result = stringValue(call.resultDisplay)
              return [name, result].filter(Boolean).join(': ')
            })
            .filter(Boolean)
            .join('\n')
        : '',
    ].filter(Boolean).join('\n')
    return textParts ? { role: 'assistant', text: textParts, timestamp } : null
  }
  if (type === 'info' || type === 'error') {
    const text = extractGeminiContent(rec.content)
    return text ? { role: 'info', text, timestamp } : null
  }
  return null
}

async function readGeminiChat(path: string): Promise<GeminiChat> {
  const text = await readFile(path, 'utf8')
  if (path.endsWith('.jsonl')) {
    const entries = await readAllEntries(path)
    const first = entries[0]
    const meta = isRecord(first) && typeof first.sessionId === 'string' ? first : {}
    const messages: TranscriptMessage[] = []
    for (const e of entries) {
      if (isRecord(e.$set)) continue
      if (e === first && typeof e.sessionId === 'string') continue
      const msg = geminiMessageFromRecord(e)
      if (msg) messages.push(msg)
    }
    return { meta, messages }
  }

  const root = JSON.parse(text) as unknown
  if (Array.isArray(root)) {
    const messages = root.map(v => isRecord(v) ? geminiMessageFromRecord(v) : null).filter((m): m is TranscriptMessage => Boolean(m))
    return { meta: {}, messages }
  }
  if (!isRecord(root)) return { meta: {}, messages: [] }
  const rawMessages = Array.isArray(root.messages)
    ? root.messages
    : Array.isArray(root.history)
      ? root.history
      : []
  const messages = rawMessages.map(v => isRecord(v) ? geminiMessageFromRecord(v) : null).filter((m): m is TranscriptMessage => Boolean(m))
  return { meta: root, messages }
}

async function geminiProjectCwd(path: string): Promise<string> {
  const projectDir = dirname(dirname(path))
  try {
    return (await readFile(join(projectDir, '.project_root'), 'utf8')).trim()
  } catch {
    return basename(projectDir)
  }
}

export function buildGeminiRow(
  chat: GeminiChat,
  path: string,
  cwd: string,
  st: Pick<Stats, 'mtimeMs' | 'birthtimeMs' | 'size'>,
  includeBody: boolean,
): SessionRow {
  const sessionId = stringValue(chat.meta.sessionId) || fileId(path)
  const firstPrompt = firstUserText(chat.messages)
  const title = compactText(firstPrompt || sessionId.slice(0, 8))
  const lastActivity = Math.max(
    newestTimestamp(chat.messages, st.mtimeMs),
    parseTimeMs(chat.meta.lastUpdated),
  )
  return {
    agent: 'gemini',
    agentLabel: AGENT_LABEL.gemini,
    sessionId,
    path,
    lastActivity,
    created: parseTimeMs(chat.meta.startTime) || st.birthtimeMs,
    size: st.size,
    title,
    branch: '',
    cwd,
    tag: '',
    summary: '',
    firstPrompt,
    customTitle: '',
    agentName: '',
    agentSetting: '',
    teamName: '',
    messageCount: chat.messages.filter(m => m.role === 'user' || m.role === 'assistant').length,
    isSidechain: chat.meta.kind === 'sub',
    isAutonomous: false,
    prNumber: 0,
    prUrl: '',
    prRepository: '',
    body: includeBody ? transcriptBody(chat.messages) : '',
  }
}

function printableStrings(buf: Uint8Array, minLength = 8): string[] {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buf)
  return (text.replace(/\uFFFD/g, '\n').match(/[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]{2,}/g) || [])
    .map(s => s.replace(/\s+/g, ' ').trim())
    .filter(s => s.length >= minLength)
}

function readProtoVarint(buf: Uint8Array, offset: number): [number, number] | null {
  let value = 0
  let shift = 0
  for (let i = offset; i < buf.length && i < offset + 10; i++) {
    const b = buf[i]!
    value += (b & 0x7f) * 2 ** shift
    if ((b & 0x80) === 0) return [value, i + 1]
    shift += 7
  }
  return null
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true })

function validProtoText(s: string, minLength: number): string {
  const text = s.replace(/\s+/g, ' ').trim()
  if (text.length < minLength) return ''
  if (!/[\p{L}\p{N}]/u.test(text)) return ''
  if (/[\x00-\x1f\x7f]/.test(text)) return ''
  return text
}

function collectProtoStrings(buf: Uint8Array, out: string[], minLength: number, depth: number): boolean {
  if (depth > 5 || buf.length < 2) return true
  let offset = 0
  let fields = 0
  while (offset < buf.length && fields++ < 10_000) {
    const keyRead = readProtoVarint(buf, offset)
    if (!keyRead) return false
    const [key, afterKey] = keyRead
    if (key === 0) return false
    offset = afterKey
    const wireType = key & 7

    if (wireType === 0) {
      const v = readProtoVarint(buf, offset)
      if (!v) return false
      offset = v[1]
    } else if (wireType === 1) {
      offset += 8
      if (offset > buf.length) return false
    } else if (wireType === 5) {
      offset += 4
      if (offset > buf.length) return false
    } else if (wireType === 2) {
      const lenRead = readProtoVarint(buf, offset)
      if (!lenRead) return false
      const [len, afterLen] = lenRead
      offset = afterLen
      if (len < 0 || offset + len > buf.length) return false
      const sub = buf.slice(offset, offset + len)
      offset += len

      try {
        const text = validProtoText(STRICT_UTF8.decode(sub), minLength)
        if (text) out.push(text)
      } catch {
        // Non-text length-delimited fields are often nested protobufs or compressed bytes.
      }
      collectProtoStrings(sub, out, minLength, depth + 1)
    } else {
      return false
    }
  }
  return true
}

export function protobufStrings(buf: Uint8Array, minLength = 2): string[] {
  const out: string[] = []
  collectProtoStrings(buf, out, minLength, 0)
  return [...new Set(out)]
}

function usefulAgyText(s: string, allowShort = false): boolean {
  if (s.length < (allowShort ? 2 : 8)) return false
  if (s.includes('\uFFFD')) return false
  if (!/[\p{L}\p{N}]/u.test(s)) return false
  if (/^CREATE (TABLE|INDEX)|^SQLite format|^indexsqlite_|^table/.test(s)) return false
  if (/(CREATE TABLE|sqlite_autoindex|battle_mode_infos|trajectory_metadata_blob)/.test(s)) return false
  if (/^[0-9a-f-]{16,}$/i.test(s)) return false
  if (/^[A-Za-z0-9_-]{16,}$/.test(s) && !s.includes(' ')) return false
  if (/^bot-[0-9a-f-]{36}$/i.test(s)) return false
  if (/^[-0-9]{8,}$/.test(s)) return false
  if (/^[a-z0-9]{6,12}$/i.test(s) && /\d/.test(s)) return false
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(s) && s.length < 80) return false
  if (/^(sessionID|DirectoryPath|toolAction|toolSummary)$/.test(s)) return false
  if (/^file:\/\//.test(s)) return false
  if (/^\/Users\/.+/.test(s) && !s.includes(' ')) return false
  if (/^[A-Za-z0-9]\/Users\//.test(s)) return false
  if (/^(buildozer|firebase|fileutil|systemctl|journalctl|launchctl|list_dir|command\(\*\)|execute_url\(\*\)|read_url\(\*\)|mcp\(\*\))$/.test(s)) return false
  return true
}

function extractAgyUserRequests(text: string): string[] {
  const out: string[] = []
  const re = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const s = m[1]?.replace(/\s+/g, ' ').trim()
    if (s) out.push(s)
  }
  return out
}

export type AgyConversationMeta = {
  conversationId: string
  title: string
  preview: string
  stepCount: number
  lastModifiedTime: number
  cwd: string
  agentName: string
  parentConversationId: string
  nestingDepth: number
  isSidechain: boolean
  archived: boolean
  appDataDir: string
  ftsBody: string
}

export function parseAgyWorkspaceUris(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  let uris: unknown[]
  try {
    const parsed = JSON.parse(trimmed) as unknown
    uris = Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    uris = [trimmed]
  }
  for (const item of uris) {
    if (typeof item !== 'string') continue
    const s = item.trim()
    if (!s) continue
    if (s.startsWith('file://')) {
      try {
        const url = new URL(s)
        let pathname = decodeURIComponent(url.pathname)
        if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1)
        if (pathname) return pathname
      } catch {
        const stripped = s.replace(/^file:\/\//, '')
        if (stripped) {
          try {
            return decodeURIComponent(stripped)
          } catch {
            return stripped
          }
        }
      }
    } else if (s.startsWith('/')) {
      return s
    }
  }
  return ''
}

export function readAgyConversationIndex(dbPath = AGY_SUMMARIES_DB): Map<string, AgyConversationMeta> {
  const out = new Map<string, AgyConversationMeta>()
  const summaryRows = readSqliteRows<Record<string, unknown>>(
    dbPath,
    `select conversation_id, title, preview, step_count, last_modified_time,
            workspace_uris, agent_name, parent_conversation_id, nesting_depth, app_data_dir
       from conversation_summaries`,
  )
  for (const r of summaryRows) {
    const conversationId = stringValue(r.conversation_id)
    if (!conversationId) continue
    const parentConversationId = stringValue(r.parent_conversation_id)
    const nestingDepth = typeof r.nesting_depth === 'number' ? r.nesting_depth : 0
    out.set(conversationId, {
      conversationId,
      title: stringValue(r.title),
      preview: stringValue(r.preview),
      stepCount: typeof r.step_count === 'number' ? r.step_count : 0,
      lastModifiedTime: parseTimeMs(r.last_modified_time),
      cwd: parseAgyWorkspaceUris(stringValue(r.workspace_uris)),
      agentName: stringValue(r.agent_name),
      parentConversationId,
      nestingDepth,
      isSidechain: Boolean(parentConversationId || nestingDepth > 0),
      archived: false,
      appDataDir: stringValue(r.app_data_dir) || 'antigravity-cli',
      ftsBody: '',
    })
  }

  if (out.size === 0) return out

  const ftsRows = readSqliteRows<Record<string, unknown>>(
    dbPath,
    `select conversation_id,
            max(archived) as archived,
            group_concat(user_body, ' ') as user_body,
            group_concat(agent_body, ' ') as agent_body
       from conversations_fts
      group by conversation_id`,
  )
  for (const r of ftsRows) {
    const conversationId = stringValue(r.conversation_id)
    const meta = out.get(conversationId)
    if (!meta) continue
    if (typeof r.archived === 'number' && r.archived !== 0) meta.archived = true
    const ftsText = [stringValue(r.user_body), stringValue(r.agent_body)]
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (ftsText) meta.ftsBody = ftsText.slice(0, MAX_SEARCH_BODY)
  }

  return out
}

function agyAppRoot(appDataDir?: string): string {
  if (!appDataDir) return AGY_ROOT
  if (appDataDir.startsWith('/')) return appDataDir
  return join(GEMINI_ROOT, appDataDir)
}

async function resolveAgyConversationPath(sessionId: string, appDataDir?: string): Promise<string> {
  const root = agyAppRoot(appDataDir)
  const candidates = [
    join(root, 'conversations', `${sessionId}.db`),
    join(root, 'conversations', `${sessionId}.pb`),
    join(root, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'),
  ]
  for (const candidate of candidates) {
    try {
      await stat(candidate)
      return candidate
    } catch {}
  }
  return ''
}

async function readAgyLastConversationCwds(): Promise<Map<string, string>> {
  try {
    const obj = JSON.parse(await readFile(AGY_LAST_CONVERSATIONS, 'utf8')) as unknown
    if (!isRecord(obj)) return new Map()
    return new Map(Object.entries(obj).map(([cwd, id]) => [String(id), cwd]))
  } catch {
    return new Map()
  }
}

type AgyHistoryPrompt = {
  text: string
  timestamp?: string
  cwd?: string
}

export function agyHistoryConversationId(entry: Record<string, unknown>, workspaceToId: Map<string, string>): string {
  return stringValue(entry.conversationId) || workspaceToId.get(stringValue(entry.workspace)) || ''
}

async function readAgyHistoryPrompts(): Promise<Map<string, AgyHistoryPrompt[]>> {
  const out = new Map<string, AgyHistoryPrompt[]>()
  try {
    const idToCwd = await readAgyLastConversationCwds()
    const workspaceToId = new Map(Array.from(idToCwd.entries()).map(([id, cwd]) => [cwd, id]))
    const text = await readFile(AGY_HISTORY, 'utf8')
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let obj: unknown
      try {
        obj = JSON.parse(line)
      } catch {
        continue
      }
      if (!isRecord(obj)) continue
      const id = agyHistoryConversationId(obj, workspaceToId)
      const display = stringValue(obj.display)
      if (!id || !display) continue
      const timestampMs = typeof obj.timestamp === 'number' ? obj.timestamp : 0
      const item: AgyHistoryPrompt = {
        text: display,
        timestamp: timestampMs ? new Date(timestampMs).toISOString() : undefined,
        cwd: stringValue(obj.workspace),
      }
      const items = out.get(id) || []
      items.push(item)
      out.set(id, items)
    }
  } catch {
    return out
  }
  return out
}

function stringsFromAgyBlob(v: unknown): string[] {
  if (!(v instanceof Uint8Array)) return []
  const proto = protobufStrings(v, 2)
  return proto.length > 0 ? proto : printableStrings(v, 2)
}

function agyRowStrings(row: Record<string, unknown>, keys: string[]): string[] {
  const out: string[] = []
  for (const key of keys) out.push(...stringsFromAgyBlob(row[key]))
  return [...new Set(out.map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean))]
}

function historyMessages(items: AgyHistoryPrompt[]): TranscriptMessage[] {
  return items
    .filter(item => usefulAgyText(item.text, true))
    .map(item => ({ role: 'user' as const, text: item.text, timestamp: item.timestamp }))
}

function mergeMessages(...groups: TranscriptMessage[][]): TranscriptMessage[] {
  const out: TranscriptMessage[] = []
  const seen = new Set<string>()
  for (const group of groups) {
    for (const m of group) {
      const key = `${m.role}\0${m.text}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(m)
    }
  }
  return out
}

type AgySessionData = {
  messages: TranscriptMessage[]
  title: string
  cwd: string
}

async function agyDataFromDb(path: string): Promise<AgySessionData> {
  const rows = readSqliteRows<Record<string, unknown>>(
    path,
    'select idx, step_type, metadata, task_details, render_info, step_payload from steps order by idx',
  )
  if (rows.length === 0) return { messages: [], title: '', cwd: '' }
  const messages: TranscriptMessage[] = []
  let title = ''
  const allStrings: string[] = []
  for (const row of rows) {
    const stepType = typeof row.step_type === 'number' ? row.step_type : 0
    if (stepType === 98) continue
    const payloadStrings = agyRowStrings(row, ['step_payload'])
    const rowStrings = payloadStrings.length > 0
      ? payloadStrings
      : agyRowStrings(row, ['metadata', 'task_details', 'render_info', 'step_payload'])
    allStrings.push(...rowStrings)

    if (stepType === 23 && !title) {
      title = rowStrings.find(s => usefulAgyText(s, false) && !s.startsWith('{')) || ''
      continue
    }

    const role: TranscriptRole = stepType === 14
      ? 'user'
      : stepType === 15
        ? 'assistant'
        : 'info'
    const allowShort = role === 'user'
    const visibleStrings = rowStrings
      .filter(s => usefulAgyText(s, allowShort))
      .filter(s => role !== 'assistant' || !(s.startsWith('{') && s.includes('"toolAction"')))
    for (const text of visibleStrings) {
      messages.push({ role, text })
    }
  }
  return {
    messages,
    title,
    cwd: agyCwdFromTexts(allStrings.map(text => ({ role: 'info' as const, text }))),
  }
}

function agyToolCallText(entry: Record<string, unknown>): string {
  const calls = entry.tool_calls
  if (!Array.isArray(calls)) return ''
  return calls
    .map(call => {
      if (!isRecord(call)) return ''
      const name = stringValue(call.name)
      const args = isRecord(call.args) ? call.args : {}
      const summary = stringValue(args.toolSummary) || stringValue(args.toolAction)
      return [name, summary].filter(Boolean).join(': ')
    })
    .filter(Boolean)
    .join('\n')
}

function cleanAgyStringValue(value: unknown): string {
  let s = stringValue(value)
  if (!s) return ''
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      s = JSON.parse(s) as string
    } catch {
      s = s.slice(1, -1)
    }
  }
  return s
}

export function agyTranscriptEntryCwd(entry: Record<string, unknown>): string {
  const calls = entry.tool_calls
  if (Array.isArray(calls)) {
    for (const call of calls) {
      if (!isRecord(call)) continue
      const args = isRecord(call.args) ? call.args : {}
      const cwd = cleanAgyStringValue(args.Cwd)
      if (cwd.startsWith('/Users/')) return cwd
    }
  }
  return ''
}

export function agyTranscriptEntryMessages(entry: Record<string, unknown>): TranscriptMessage[] {
  const source = stringValue(entry.source)
  const type = stringValue(entry.type)
  if (source === 'SYSTEM' || type === 'CONVERSATION_HISTORY') return []

  const timestamp = stringValue(entry.created_at) || undefined
  const content = stringValue(entry.content)

  if (source === 'USER_EXPLICIT' || type === 'USER_INPUT') {
    const requests = extractAgyUserRequests(content)
    const texts = requests.length > 0 ? requests : [content]
    return texts
      .map(text => text.replace(/\s+/g, ' ').trim())
      .filter(text => usefulAgyText(text, true))
      .map(text => ({ role: 'user' as const, text, timestamp }))
  }

  if (source === 'MODEL') {
    if (content) {
      const role: TranscriptRole = type === 'PLANNER_RESPONSE' ? 'assistant' : 'info'
      return [{ role, text: content.replace(/\s+/g, ' ').trim(), timestamp }]
    }
    const toolText = agyToolCallText(entry)
    if (toolText) return [{ role: 'info', text: toolText, timestamp }]
  }

  if (content && type) {
    return [{ role: 'info', text: content.replace(/\s+/g, ' ').trim(), timestamp }]
  }
  return []
}

async function readAgyBrainData(sessionId: string, appDataDir?: string): Promise<AgySessionData> {
  const brainRoot = appDataDir ? join(agyAppRoot(appDataDir), 'brain') : AGY_BRAIN_ROOT
  const path = join(brainRoot, sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  let text = ''
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return { messages: [], title: '', cwd: '' }
  }

  const messages: TranscriptMessage[] = []
  let cwd = ''
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let obj: unknown
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(obj)) continue
    if (!cwd) cwd = agyTranscriptEntryCwd(obj)
    messages.push(...agyTranscriptEntryMessages(obj))
  }

  return {
    messages,
    title: firstUserText(messages),
    cwd: cwd || agyCwdFromTexts(messages),
  }
}

async function readAgySessionData(
  path: string,
  history: AgyHistoryPrompt[] = [],
  summary?: AgyConversationMeta,
  forPreview = false,
): Promise<AgySessionData> {
  const sessionId = summary?.conversationId || fileId(path)
  const fromHistory = historyMessages(history)
  const fromBrain = await readAgyBrainData(sessionId, summary?.appDataDir)
  const historyCwd = history.find(item => item.cwd)?.cwd || ''

  // Prefer brain transcript.jsonl when available: it is structured, fast, and
  // avoids decoding multi-megabyte SQLite protobuf step tables.
  if (fromBrain.messages.length > 0) {
    const messages = mergeMessages(fromBrain.messages, fromHistory)
    const title = summary?.title || fromBrain.title || fromHistory[0]?.text || `agy conversation ${sessionId.slice(0, 8)}`
    const cwd = summary?.cwd || historyCwd || fromBrain.cwd || ''
    return { messages, title, cwd }
  }

  // When scanning (not previewing) and FTS text is already indexed in
  // conversation_summaries.db, skip decoding raw .db/.pb blobs.
  if (!forPreview && summary?.ftsBody) {
    const ftsMessages: TranscriptMessage[] = [{ role: 'info', text: summary.ftsBody }]
    const messages = mergeMessages(fromHistory, ftsMessages)
    const title = summary.title || summary.preview || fromHistory[0]?.text || `agy conversation ${sessionId.slice(0, 8)}`
    const cwd = summary.cwd || historyCwd || ''
    return { messages, title, cwd }
  }

  const fromFile = path.endsWith('.db') && path !== AGY_SUMMARIES_DB
    ? await agyDataFromDb(path)
    : {
        messages: [] as TranscriptMessage[],
        title: '',
        cwd: '',
      }

  if (path.endsWith('.pb')) {
    try {
      const buf = await readFile(path)
      fromFile.messages = protobufStrings(buf, 2)
        .filter(s => usefulAgyText(s, false))
        .slice(0, 120)
        .map(text => ({ role: 'info' as const, text }))
      fromFile.cwd = agyCwdFromTexts(fromFile.messages)
    } catch {}
  }

  const texts = fromFile.messages.map(m => m.text)
  const joined = texts.join('\n')
  const requests = extractAgyUserRequests(joined)
  const requestMessages = requests.map(text => ({ role: 'user' as const, text }))
  const title = summary?.title || fromFile.title || summary?.preview || fromHistory[0]?.text || `agy conversation ${sessionId.slice(0, 8)}`
  const cwd = summary?.cwd || historyCwd || fromFile.cwd || ''

  if (requests.length > 0) {
    return { messages: mergeMessages(fromHistory, requestMessages, fromFile.messages), title, cwd }
  }
  return { messages: mergeMessages(fromHistory, fromFile.messages), title, cwd }
}

function isLikelyAgyInternalOrFilePath(p: string): boolean {
  if (!p) return true
  if (p.includes('/.gemini/antigravity')) return true
  if (/\.[a-zA-Z0-9]{1,8}\.?$/.test(basename(p))) return true
  return false
}

function agyCwdFromTexts(messages: TranscriptMessage[], fallback = ''): string {
  const text = messages.map(m => m.text).join('\n')
  for (const m of text.matchAll(/file:\/\/(\/Users\/[^\s"<]+)/g)) {
    const decoded = decodeURIComponent(m[1]!)
    if (!isLikelyAgyInternalOrFilePath(decoded)) return decoded
  }
  for (const m of text.matchAll(/(\/Users\/[^\s"<]+(?:\/[^\s"<]+)*)/g)) {
    const candidate = m[1]!
    if (!isLikelyAgyInternalOrFilePath(candidate)) return candidate
  }
  return fallback
}

export function buildAgyRow(
  messages: TranscriptMessage[],
  path: string,
  cachedCwd: string,
  st: Pick<Stats, 'mtimeMs' | 'birthtimeMs' | 'size'>,
  includeBody: boolean,
  titleHint = '',
  summary?: AgyConversationMeta,
): SessionRow {
  const sessionId = summary?.conversationId || fileId(path)
  const cwd = summary?.cwd || cachedCwd || agyCwdFromTexts(messages)
  const firstPrompt = firstUserText(messages) || compactText(summary?.preview || '')
  const title = compactText(
    summary?.title ||
    titleHint ||
    summary?.preview ||
    firstPrompt ||
    `agy conversation ${sessionId.slice(0, 8)}`,
  )
  const lastActivity = Math.max(
    summary?.lastModifiedTime || 0,
    newestTimestamp(messages, 0),
    st.mtimeMs,
  )
  const body = includeBody
    ? (transcriptBody(messages) || summary?.ftsBody || '')
    : ''
  return {
    agent: 'agy',
    agentLabel: AGENT_LABEL.agy,
    sessionId,
    path,
    lastActivity,
    created: st.birthtimeMs || lastActivity,
    size: st.size,
    title,
    branch: '',
    cwd,
    tag: '',
    summary: summary?.preview || '',
    firstPrompt,
    customTitle: summary?.title || '',
    agentName: summary?.agentName || '',
    agentSetting: '',
    teamName: '',
    messageCount: messages.length || summary?.stepCount || 0,
    isSidechain: summary?.isSidechain ?? false,
    isAutonomous: false,
    prNumber: 0,
    prUrl: '',
    prRepository: '',
    body,
  }
}

async function parseSession(path: string, includeBody: boolean): Promise<SessionRow | null> {
  try {
    const [st, entries] = await Promise.all([stat(path), readAllEntries(path)])
    return buildRow(entries, path, st, includeBody)
  } catch {
    return null
  }
}

async function parseCodexSession(path: string, includeBody: boolean, index: Map<string, CodexThreadMeta>): Promise<SessionRow | null> {
  try {
    const [st, entries] = await Promise.all([stat(path), readAllEntries(path)])
    return buildCodexRow(entries, path, st, includeBody, index)
  } catch {
    return null
  }
}

async function parseGeminiSession(path: string, includeBody: boolean): Promise<SessionRow | null> {
  try {
    const [st, chat, cwd] = await Promise.all([stat(path), readGeminiChat(path), geminiProjectCwd(path)])
    return buildGeminiRow(chat, path, cwd, st, includeBody)
  } catch {
    return null
  }
}

async function parseAgySession(
  path: string,
  includeBody: boolean,
  cwdById: Map<string, string>,
  historyById: Map<string, AgyHistoryPrompt[]>,
  summary?: AgyConversationMeta,
): Promise<SessionRow | null> {
  try {
    const sessionId = summary?.conversationId || fileId(path)
    const fallbackStat = {
      mtimeMs: summary?.lastModifiedTime || 0,
      birthtimeMs: summary?.lastModifiedTime || 0,
      size: 0,
    }
    const st = path ? await stat(path).catch(() => fallbackStat) : fallbackStat
    if (!includeBody && summary) {
      return buildAgyRow([], path, summary.cwd || cwdById.get(sessionId) || '', st, false, summary.title, summary)
    }
    const data = await readAgySessionData(path, historyById.get(sessionId) || [], summary, false)
    return buildAgyRow(data.messages, path, summary?.cwd || cwdById.get(sessionId) || data.cwd, st, includeBody, data.title, summary)
  } catch {
    return null
  }
}

export function shortenCwd(cwd: string): string {
  if (!cwd) return ''
  const home = homedir()
  return cwd.startsWith(home + '/') || cwd === home ? '~' + cwd.slice(home.length) : cwd
}

async function listProjectDirs(rootCwd: string | null): Promise<string[]> {
  if (rootCwd) {
    const dir = join(PROJECTS_ROOT, encodeCwd(rootCwd))
    try {
      await stat(dir)
      return [dir]
    } catch {
      return []
    }
  }
  try {
    const entries = await readdir(PROJECTS_ROOT, { withFileTypes: true })
    return entries.filter(d => d.isDirectory()).map(d => join(PROJECTS_ROOT, d.name))
  } catch {
    return []
  }
}

async function collectSessionFiles(projectDirs: string[]): Promise<string[]> {
  const out: string[] = []
  await Promise.all(
    projectDirs.map(async dir => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith('.jsonl')) continue
        const id = basename(e.name, '.jsonl')
        if (!UUID_RE.test(id)) continue
        out.push(join(dir, e.name))
      }
    }),
  )
  return out
}

async function walkFiles(root: string, accept: (path: string) => boolean, maxDepth = 8): Promise<string[]> {
  const out: string[] = []
  async function walk(dir: string, depth: number) {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    await Promise.all(entries.map(async e => {
      const path = join(dir, e.name)
      if (e.isDirectory()) {
        await walk(path, depth + 1)
      } else if (e.isFile() && accept(path)) {
        out.push(path)
      }
    }))
  }
  await walk(root, 0)
  return out
}

async function collectCodexSessionFiles(): Promise<string[]> {
  return walkFiles(CODEX_SESSIONS_ROOT, p => p.endsWith('.jsonl') && basename(p).startsWith('rollout-'), 5)
}

async function collectGeminiSessionFiles(): Promise<string[]> {
  return walkFiles(GEMINI_TMP_ROOT, p => /\/chats\/session-.*\.jsonl?$/i.test(p), 4)
}

async function collectAgySessionFiles(): Promise<string[]> {
  return walkFiles(AGY_CONVERSATIONS_ROOT, p => /\.(pb|db)$/i.test(p), 1)
}

async function collectRows(agents: AgentKind[], includeBody: boolean, rootCwd: string | null = null): Promise<SessionRow[]> {
  const chunks: SessionRow[][] = []

  if (agents.includes('claude')) {
    const projectDirs = await listProjectDirs(rootCwd)
    const files = await collectSessionFiles(projectDirs)
    const parsed = await pMap(files, PARSE_CONCURRENCY, f =>
      parseSession(f, includeBody).catch(() => null),
    )
    chunks.push(parsed.filter((r): r is SessionRow => {
      if (!r) return false
      if (r.isSidechain) return false
      if (r.teamName) return false
      if (!r.firstPrompt && !r.customTitle) return false
      return true
    }))
  }

  if (agents.includes('codex')) {
    const [files, index] = await Promise.all([collectCodexSessionFiles(), readCodexThreadIndex()])
    const parsed = await pMap(files, PARSE_CONCURRENCY, f =>
      parseCodexSession(f, includeBody, index).catch(() => null),
    )
    chunks.push(parsed.filter((r): r is SessionRow => Boolean(r && r.sessionId && (r.firstPrompt || r.title))))
  }

  if (agents.includes('gemini')) {
    const files = await collectGeminiSessionFiles()
    const parsed = await pMap(files, PARSE_CONCURRENCY, f =>
      parseGeminiSession(f, includeBody).catch(() => null),
    )
    chunks.push(parsed.filter((r): r is SessionRow => Boolean(r && r.sessionId && !r.isSidechain && (r.firstPrompt || r.title))))
  }

  if (agents.includes('agy')) {
    const [files, cwdById, historyById] = await Promise.all([
      collectAgySessionFiles(),
      readAgyLastConversationCwds(),
      readAgyHistoryPrompts(),
    ])
    const summaryIndex = readAgyConversationIndex()
    const targets: Array<{ path: string; summary?: AgyConversationMeta }> = []
    const seenIds = new Set<string>()

    if (summaryIndex.size > 0) {
      const topLevel = [...summaryIndex.values()].filter(s => !s.isSidechain && !s.archived)
      const resolved = await pMap(topLevel, PARSE_CONCURRENCY, async summary => ({
        path: (await resolveAgyConversationPath(summary.conversationId, summary.appDataDir)) || AGY_SUMMARIES_DB,
        summary,
      }))
      for (const item of resolved) {
        targets.push(item)
        seenIds.add(item.summary.conversationId)
      }
    }

    for (const file of files) {
      const id = fileId(file)
      if (!id || seenIds.has(id)) continue
      const existing = summaryIndex.get(id)
      if (existing && (existing.isSidechain || existing.archived)) continue
      targets.push({ path: file, summary: existing })
      seenIds.add(id)
    }

    const parsed = await pMap(targets, Math.min(8, PARSE_CONCURRENCY), target =>
      parseAgySession(target.path, includeBody, cwdById, historyById, target.summary).catch(() => null),
    )
    chunks.push(parsed.filter((r): r is SessionRow => Boolean(r && r.sessionId && !r.isSidechain)))
  }

  let rows = chunks.flat()
  // Claude rows are already narrowed via listProjectDirs (one encoded
  // project dir); codex/gemini/agy only record cwd per session, so
  // filter them here. Exact match — same scope as `claude --resume`.
  if (rootCwd) rows = rows.filter(r => r.agent === 'claude' || r.cwd === rootCwd)
  return rows
    .sort((a, b) => b.lastActivity - a.lastActivity || b.created - a.created || a.agent.localeCompare(b.agent))
}

// Bounded-concurrency map. Without this, users with hundreds of session
// files would open hundreds of fds at once (macOS default ulimit is 256).
async function pMap<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i]!)
    }
  })
  await Promise.all(workers)
  return out
}

// ── formatting ───────────────────────────────────────────────────────────────
function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`
  return `${(n / 1024 / 1024).toFixed(1)}MB`
}

function formatAge(mtime: number): string {
  const sec = Math.max(0, (Date.now() - mtime) / 1000)
  if (sec < 60) return `${sec | 0}s`
  if (sec < 3600) return `${(sec / 60) | 0}m`
  if (sec < 86400) return `${(sec / 3600) | 0}h`
  return `${(sec / 86400) | 0}d`
}

function ageLabel(mtime: number): string {
  return `${formatAge(mtime)} ago`
}

function ageColumnWidth(rows: SessionRow[], withAgo: boolean): number {
  return rows.reduce((max, r) => {
    const label = withAgo ? ageLabel(r.lastActivity) : formatAge(r.lastActivity)
    return Math.max(max, label.length)
  }, 0)
}

function clip(s: string, n: number): string {
  if (s.length <= n) return s
  return s.slice(0, n - 1) + '…'
}

const RESET = '\x1b[0m'
const DIM = '\x1b[2m'
const BOLD = '\x1b[1m'
const CYAN = '\x1b[36m'
const YELLOW = '\x1b[33m'
const GREEN = '\x1b[32m'
const MAGENTA = '\x1b[35m'
const HL = '\x1b[1;30;43m' // black on yellow

// ── tree picker state/rendering ──────────────────────────────────────────────
type TreeState = {
  version: typeof TREE_STATE_VERSION
  rows: SessionRow[]
  searchFile: string
  dirLimits: Record<string, number>
  collapsedDirs: Record<string, boolean>
  searchFzfArgs: string[]
  currentBranches: Record<string, string>
}

type TreeItemType = 'dir' | 'session' | 'more'

function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

function tsvField(s: string): string {
  return s.replace(/[\t\r\n]/g, ' ')
}

function renderTreeCommand(stateFile: string): string {
  return `${SELF_INVOCATION} render-tree ${shellQuote(stateFile)}`
}

function extractSearchFzfArgs(fzfArgs: string[]): string[] {
  const out: string[] = []
  for (const arg of fzfArgs) {
    if (
      arg === '-e' ||
      arg === '--exact' ||
      arg === '+x' ||
      arg === '--no-extended' ||
      arg === '-i' ||
      arg === '--ignore-case' ||
      arg === '+i' ||
      arg === '--no-ignore-case' ||
      arg === '--smart-case' ||
      arg === '--literal' ||
      arg === '+s' ||
      arg === '--no-sort' ||
      arg.startsWith('--algo=') ||
      arg.startsWith('--scheme=') ||
      arg.startsWith('--tiebreak=')
    ) {
      out.push(arg)
    }
  }
  return out
}

function hasFzfOption(fzfArgs: string[], opt: string): boolean {
  return fzfArgs.some(arg => arg === opt || arg.startsWith(opt + '='))
}

function sessionSearchText(r: SessionRow): string {
  const prInfo = r.prNumber ? `pr #${r.prNumber} ${r.prRepository} ${r.prUrl}` : ''
  return [
    r.agent,
    r.agentLabel,
    r.title,
    r.customTitle,
    r.agentName,
    r.agentSetting,
    r.summary,
    r.firstPrompt,
    r.branch,
    r.cwd,
    r.tag ? `#${r.tag}` : '',
    r.sessionId,
    prInfo,
    r.body,
  ]
    .filter(Boolean)
    .join(' ')
    .replace(/[\t\r\n\0]/g, ' ')
}

async function fzfFilterRows(rows: SessionRow[], query: string, searchFzfArgs: string[], searchFile?: string): Promise<SessionRow[]> {
  const q = query.trim()
  if (!q) return rows
  if (rows.length === 0) return []

  const input = searchFile
    ? await Bun.file(searchFile).text()
    : rows.map(r => `${sessionSearchText(r)}\t${r.sessionId}`).join('\n')
  const fzf = Bun.spawn(
    [
      'fzf',
      '--filter',
      query,
      '--delimiter=\t',
      '--nth=1',
      '--accept-nth=2',
      ...searchFzfArgs,
    ],
    {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, FZF_DEFAULT_OPTS: '', FZF_DEFAULT_OPTS_FILE: '' },
    },
  )
  fzf.stdin.write(input)
  await fzf.stdin.end()
  const [out, err, code] = await Promise.all([
    new Response(fzf.stdout).text(),
    new Response(fzf.stderr).text(),
    fzf.exited,
  ])
  if (code !== 0 && code !== 1) {
    throw new Error(err.trim() || `fzf --filter exited ${code}`)
  }
  if (!out.trim()) return []

  const byId = new Map(rows.map(r => [r.sessionId, r] as const))
  return out
    .split('\n')
    .map(id => byId.get(id.trim()))
    .filter((r): r is SessionRow => Boolean(r))
}

type DirectoryGroup = {
  cwd: string
  rows: SessionRow[]
  lastActivity: number
}

function groupRowsByCwd(rows: SessionRow[]): DirectoryGroup[] {
  const map = new Map<string, SessionRow[]>()
  for (const r of rows) {
    const cwd = r.cwd || dirname(r.path)
    const group = map.get(cwd)
    if (group) group.push(r)
    else map.set(cwd, [r])
  }
  return [...map.entries()]
    .map(([cwd, groupRows]) => ({
      cwd,
      rows: groupRows,
      lastActivity: Math.max(...groupRows.map(r => r.lastActivity)),
    }))
    .sort((a, b) => b.lastActivity - a.lastActivity || shortenCwd(a.cwd).localeCompare(shortenCwd(b.cwd)))
}

async function currentGitBranch(cwd: string): Promise<string> {
  if (!cwd) return ''
  try {
    const git = Bun.spawn(['git', '-C', cwd, 'branch', '--show-current'], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, , code] = await Promise.all([
      new Response(git.stdout).text(),
      new Response(git.stderr).text(),
      git.exited,
    ])
    if (code !== 0) return ''
    return out.trim().split('\n')[0]?.trim() || ''
  } catch {
    return ''
  }
}

async function currentBranchesByCwd(cwds: string[]): Promise<Record<string, string>> {
  const pairs = await pMap([...new Set(cwds)].filter(Boolean), PARSE_CONCURRENCY, async cwd => {
    return [cwd, await currentGitBranch(cwd)] as const
  })
  return Object.fromEntries(pairs.filter(([, branch]) => branch))
}

function treeTsvLine(
  display: string,
  type: TreeItemType,
  key: string,
  sessionId = '',
  path = '',
  cwd = '',
  agent: AgentKind | '' = '',
): string {
  return [display, type, key, sessionId, path, cwd, agent].map(tsvField).join('\t')
}

function directoryDisplay(
  group: DirectoryGroup,
  shownCount: number,
  visibleCount: number,
  queryActive: boolean,
  currentBranch: string,
  collapsed: boolean,
): string {
  const total = group.rows.length
  const count = collapsed
    ? queryActive
      ? `${visibleCount} matches`
      : `${total} sessions`
    : queryActive
      ? `${shownCount}/${visibleCount} matches`
      : `${shownCount}/${total} shown`
  // The path stays uncolored (bold only), like the session title: fzf
  // can't override a foreground color the row already carries, so a
  // hardcoded one lands on the cursor row's highlight background and
  // loses contrast (badly on light themes). The arrow keeps the magenta
  // so the row is still color-coded at a glance.
  return [
    MAGENTA + (collapsed ? '▸' : '▾') + RESET + ' ' + BOLD + clip(shortenCwd(group.cwd), 96) + RESET,
    currentBranch ? CYAN + clip(currentBranch, 32) + RESET : '',
    DIM + count + RESET,
    DIM + 'last' + RESET + ' ' + formatAge(group.lastActivity),
  ].filter(Boolean).join('  ')
}

function sessionDisplay(r: SessionRow, isLast: boolean, currentBranch: string, ageWidth: number): string {
  const prLabel = r.prNumber ? `PR #${r.prNumber}` : ''
  const branchLabel = r.branch && currentBranch && r.branch !== currentBranch ? r.branch : ''
  return [
    DIM + (isLast ? '└─' : '├─') + RESET + ' ' + formatAge(r.lastActivity).padStart(ageWidth),
    DIM + '[' + r.agentLabel + ']' + RESET,
    clip(r.title || '(untitled)', 76),
    branchLabel ? CYAN + clip(branchLabel, 32) + RESET : '',
    r.tag ? YELLOW + '#' + r.tag + RESET : '',
    prLabel ? GREEN + prLabel + RESET : '',
    DIM + r.messageCount + 'msg' + RESET,
  ]
    .filter(Boolean)
    .join('  ')
}

async function readTreeState(stateFile: string): Promise<TreeState> {
  const state = JSON.parse(await Bun.file(stateFile).text()) as TreeState
  if (state.version !== TREE_STATE_VERSION || !Array.isArray(state.rows) || typeof state.searchFile !== 'string') {
    throw new Error('invalid tree state')
  }
  for (const r of state.rows) {
    r.agent ||= 'claude'
    r.agentLabel ||= AGENT_LABEL[r.agent] || r.agent
  }
  state.collapsedDirs ||= {}
  state.currentBranches ||= {}
  return state
}

async function writeTreeState(stateFile: string, state: TreeState): Promise<void> {
  await Bun.write(stateFile, JSON.stringify(state))
}

async function renderTreeTsv(state: TreeState, query: string): Promise<string> {
  const q = query.trim()
  const matchedRows = await fzfFilterRows(state.rows, q, state.searchFzfArgs, state.searchFile)
  if (matchedRows.length === 0) return ''

  const queryActive = q.length > 0
  const matchedByCwd = new Map<string, SessionRow[]>()
  const bestRankByCwd = new Map<string, number>()
  for (let rank = 0; rank < matchedRows.length; rank++) {
    const r = matchedRows[rank]!
    const cwd = r.cwd || dirname(r.path)
    const group = matchedByCwd.get(cwd)
    if (group) group.push(r)
    else matchedByCwd.set(cwd, [r])
    if (!bestRankByCwd.has(cwd)) bestRankByCwd.set(cwd, rank)
  }

  const allGroups = groupRowsByCwd(state.rows).sort((a, b) => {
    if (!queryActive) return 0
    return (bestRankByCwd.get(a.cwd) ?? Number.MAX_SAFE_INTEGER) - (bestRankByCwd.get(b.cwd) ?? Number.MAX_SAFE_INTEGER)
  })
  const renderGroups: Array<{
    group: DirectoryGroup
    visibleRows: SessionRow[]
    shownRows: SessionRow[]
    collapsed: boolean
    currentBranch: string
  }> = []
  for (const group of allGroups) {
    const visibleRows = matchedByCwd.get(group.cwd)
    if (!visibleRows || visibleRows.length === 0) continue

    const limit = Math.max(DEFAULT_DIR_LIMIT, state.dirLimits[group.cwd] || DEFAULT_DIR_LIMIT)
    const collapsed = state.collapsedDirs[group.cwd] === true
    const shownRows = collapsed ? [] : visibleRows.slice(0, limit)
    const currentBranch = state.currentBranches[group.cwd] || ''
    renderGroups.push({ group, visibleRows, shownRows, collapsed, currentBranch })
  }

  const ageWidth = ageColumnWidth(renderGroups.flatMap(g => g.shownRows), false)
  const lines: string[] = []
  for (const { group, visibleRows, shownRows, collapsed, currentBranch } of renderGroups) {
    lines.push(treeTsvLine(directoryDisplay(group, shownRows.length, visibleRows.length, queryActive, currentBranch, collapsed), 'dir', group.cwd, '', '', group.cwd, ''))

    if (collapsed) continue

    shownRows.forEach((r, idx) => {
      const hasMore = shownRows.length < visibleRows.length
      lines.push(treeTsvLine(sessionDisplay(r, !hasMore && idx === shownRows.length - 1, currentBranch, ageWidth), 'session', r.sessionId, r.sessionId, r.path, r.cwd, r.agent))
    })
    if (shownRows.length < visibleRows.length) {
      const moreCount = Math.min(DIR_LIMIT_STEP, visibleRows.length - shownRows.length)
      const remaining = visibleRows.length - shownRows.length
      const display = [
        DIM + '└─' + RESET,
        GREEN + `[+${moreCount}]` + RESET,
        `show ${moreCount} more`,
        DIM + `(${remaining} remaining)` + RESET,
      ].join('  ')
      lines.push(treeTsvLine(display, 'more', group.cwd, '', '', group.cwd, ''))
    }
  }
  return lines.join('\n')
}

async function runRenderTree(stateFile: string) {
  const state = await readTreeState(stateFile)
  const tsv = await renderTreeTsv(state, process.env.FZF_QUERY || '')
  if (tsv) stdout.write(tsv + '\n')
}

async function runTreeEnter(stateFile: string, type: string, key: string) {
  if (type === 'session') {
    console.log('accept')
    return
  }

  if (type === 'dir') {
    const state = await readTreeState(stateFile)
    state.collapsedDirs ||= {}
    if (state.collapsedDirs[key]) delete state.collapsedDirs[key]
    else state.collapsedDirs[key] = true
    await writeTreeState(stateFile, state)
    console.log(`reload(${renderTreeCommand(stateFile)})+refresh-preview`)
    return
  }

  if (type !== 'more') {
    console.log('ignore')
    return
  }

  const state = await readTreeState(stateFile)
  state.dirLimits ||= {}
  state.dirLimits[key] = Math.max(DEFAULT_DIR_LIMIT, state.dirLimits[key] || DEFAULT_DIR_LIMIT) + DIR_LIMIT_STEP
  await writeTreeState(stateFile, state)
  console.log(`reload(${renderTreeCommand(stateFile)})+refresh-preview`)
}

async function runTreeCopy(type: string, sessionId: string) {
  if (type !== 'session' || !sessionId) {
    console.log('bell')
    return
  }
  const cmd = findClipboardArgv()
  if (!cmd) {
    console.log('change-header:no clipboard backend found')
    return
  }
  Bun.spawn(cmd, { stdin: new Response(sessionId).body! })
  console.log('abort')
}

async function runDirectoryPreview(stateFile: string, cwd: string, query: string) {
  const state = await readTreeState(stateFile)
  const rows = state.rows.filter(r => (r.cwd || dirname(r.path)) === cwd)
  const q = query.trim()
  const visibleRows = q
    ? (await fzfFilterRows(state.rows, q, state.searchFzfArgs, state.searchFile))
        .filter(r => (r.cwd || dirname(r.path)) === cwd)
    : rows
  const lastActivity = rows.length ? Math.max(...rows.map(r => r.lastActivity)) : 0

  console.log(BOLD + MAGENTA + shortenCwd(cwd) + RESET)
  console.log(
    `${DIM}type:${RESET}   directory  ${DIM}sessions:${RESET} ${q ? `${visibleRows.length}/${rows.length} matched` : rows.length}  ` +
      `${DIM}last:${RESET} ${lastActivity ? ageLabel(lastActivity) : '-'}`,
  )
  if (q) {
    console.log(DIM + 'showing matching sessions in this directory' + RESET)
  }
  console.log(DIM + '─'.repeat(60) + RESET)

  if (rows.length === 0) {
    console.log(DIM + '(no sessions in this directory)' + RESET)
    return
  }
  if (visibleRows.length === 0) {
    console.log(DIM + '(no sessions in this directory match the query)' + RESET)
    return
  }

  const previewRows = visibleRows.slice(0, 24)
  const ageWidth = ageColumnWidth(previewRows, true)
  for (const r of previewRows) {
    const parts = [
      ageLabel(r.lastActivity).padStart(ageWidth),
      DIM + '[' + r.agentLabel + ']' + RESET,
      CYAN + clip(r.branch || '-', 28) + RESET,
      BOLD + clip(r.title || '(untitled)', 90) + RESET,
      r.tag ? YELLOW + '#' + r.tag + RESET : '',
      DIM + r.messageCount + 'msg' + RESET,
    ].filter(Boolean)
    console.log(parts.join('  '))
  }
  if (visibleRows.length > 24) {
    console.log(DIM + `\n…${visibleRows.length - 24} more` + RESET)
  }
}

async function runPreviewItem(stateFile: string, type: string, key: string, sessionId: string, path: string, agent: string) {
  const query = process.env.FZF_QUERY || ''
  if (type === 'dir') {
    await runDirectoryPreview(stateFile, key, query)
    return
  }
  if (type === 'more') {
    await runDirectoryPreview(stateFile, key, query)
    return
  }
  if (type === 'session') {
    await runPreview(sessionId, path, query, parseAgentKind(agent) || 'claude')
    return
  }
  console.log(DIM + '(no item selected)' + RESET)
}

function autoPreviewWindow(cols: number, lines: number): string {
  if (!Number.isFinite(cols) || !Number.isFinite(lines) || cols <= 0 || lines <= 0) {
    return PREVIEW_RIGHT
  }

  const previewCols = Math.floor(cols * 0.6)
  const listCols = cols - previewCols
  const cellRatio = cols / Math.max(1, lines)
  return listCols >= 44 && previewCols >= 60 && cellRatio >= 2.5
    ? PREVIEW_RIGHT
    : PREVIEW_DOWN
}

async function runPreviewLayout() {
  const cols = Number(process.env.FZF_COLUMNS || process.env.COLUMNS || 0)
  const lines = Number(process.env.FZF_LINES || process.env.LINES || 0)
  console.log(`change-preview-window(${autoPreviewWindow(cols, lines)})`)
}

// ── clipboard (cross-platform) ───────────────────────────────────────────────
// Returns argv to pipe stdin to the system clipboard, or null if no
// backend is installed. Picks the first available on the platform.
export function findClipboardArgv(): string[] | null {
  const candidates: string[][] =
    platform === 'darwin'
      ? [['pbcopy']]
      : platform === 'win32'
        ? [['clip']]
        : [
            ['wl-copy'],
            ['xclip', '-selection', 'clipboard'],
            ['xsel', '--clipboard', '--input'],
          ]
  for (const c of candidates) {
    if (Bun.which(c[0]!)) return c
  }
  return null
}

function clipboardShellPipeline(): string | null {
  const argv = findClipboardArgv()
  if (!argv) return null
  return argv.map(a => JSON.stringify(a)).join(' ')
}

export function findBatArgv(): string[] | null {
  for (const name of ['bat', 'batcat']) {
    if (Bun.which(name)) return [name]
  }
  return null
}

async function writeMarkdownPreview(text: string) {
  const bat = findBatArgv()
  if (!bat) {
    stdout.write(text.endsWith('\n') ? text : text + '\n')
    return
  }

  try {
    const p = Bun.spawn(
      [
        ...bat,
        '--language=markdown',
        '--style=plain',
        '--color=always',
        '--paging=never',
        '--wrap=never',
        '--theme=ansi',
      ],
      {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, BAT_PAGER: 'cat' },
      },
    )
    p.stdin.write(text)
    await p.stdin.end()
    const [out, , code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ])
    if (code === 0 && out) {
      stdout.write(out)
      return
    }
  } catch {}

  stdout.write(text.endsWith('\n') ? text : text + '\n')
}

const RESUME_ENV: Record<AgentKind, string> = {
  claude: 'CCRESUME_CLAUDE_RESUME',
  codex: 'CCRESUME_CODEX_RESUME',
  gemini: 'CCRESUME_GEMINI_RESUME',
  agy: 'CCRESUME_AGY_RESUME',
}

export function resumeArgvFromTemplate(template: string, sessionId: string, envName = 'resume template'): string[] {
  if (!template.includes('{id}')) throw new Error(`${envName} must contain {id}`)
  const script = template.split('{id}').join('"$1"').trim()
  if (!script) throw new Error(`${envName} must define a command`)
  return ['bash', '-lc', script, 'ccresume', sessionId]
}

export function resumeArgv(agent: AgentKind, sessionId: string, env: Record<string, string | undefined> = process.env): string[] {
  const envName = RESUME_ENV[agent]
  const template = env[envName]?.trim()
  if (template) return resumeArgvFromTemplate(template, sessionId, envName)

  switch (agent) {
    case 'claude':
      return ['claude', '--resume', sessionId]
    case 'codex':
      return ['codex', 'resume', sessionId]
    case 'gemini':
      return ['gemini', '--resume', sessionId]
    case 'agy':
      return ['agy', '--conversation', sessionId]
  }
}

// ── arg parsing ──────────────────────────────────────────────────────────────
type Args = {
  includeBody: boolean
  action: 'id' | 'path' | 'cwd' | 'both' | 'resume' | 'copy'
  agents: AgentKind[]
  rootCwd: string | null
  query: string
  dump: boolean
  fzfPassthrough: string[]
}

const VALID_ACTIONS = ['id', 'path', 'cwd', 'both', 'resume', 'copy'] as const

// Our flags. Anything else with a leading '-' is forwarded to fzf
// verbatim. Bare positionals become the query.
const OWN_BOOL_FLAGS = new Set(['--no-transcript', '--dump'])
const OWN_VALUE_FLAGS = new Set(['--action', '--agent'])

function parseAgentKind(v: string): AgentKind | null {
  return (AGENT_KINDS as readonly string[]).includes(v) ? v as AgentKind : null
}

function parseAgentList(v: string | undefined): AgentKind[] {
  if (!v || v === 'all') return DEFAULT_AGENTS
  const agents: AgentKind[] = []
  for (const raw of v.split(',')) {
    const name = raw.trim()
    const agent = parseAgentKind(name)
    if (!agent) die(`--agent must be one of: all, ${AGENT_KINDS.join(', ')} (got: '${name}')`)
    if (!agents.includes(agent)) agents.push(agent)
  }
  if (agents.length === 0) die('--agent requires at least one agent')
  return agents
}

function die(msg: string): never {
  console.error(`ccresume: ${msg}`)
  console.error(`(try --help)`)
  exit(2)
}

function parseArgs(rest: string[]): Args {
  const own: string[] = []
  const fzfPassthrough: string[] = []
  const positionals: string[] = []
  let rootCwd: string | null = null
  let i = 0
  let sawDashDash = false
  while (i < rest.length) {
    const tok = rest[i]!
    if (sawDashDash) {
      fzfPassthrough.push(tok)
      i++
      continue
    }
    if (tok === '--') {
      sawDashDash = true
      i++
      continue
    }
    // Optional-value flag; handled outside nodeParseArgs. Bare --cwd is
    // the invocation directory; a different dir must use --cwd=PATH
    // (a space-separated value would be ambiguous with the query).
    if (tok === '--cwd' || tok.startsWith('--cwd=')) {
      let p = tok === '--cwd' ? process.cwd() : tok.slice('--cwd='.length)
      // Shells don't tilde-expand after `=` (bash at least), do it here.
      if (p === '~' || p.startsWith('~/')) p = join(homedir(), p.slice(1))
      rootCwd = resolve(p)
      i++
      continue
    }
    if (tok === '-h' || tok === '--help') {
      printHelp()
      exit(0)
    }
    if (tok === '--version') {
      console.log(`ccresume ${VERSION}`)
      exit(0)
    }
    const eq = tok.indexOf('=')
    const keyPart = eq >= 0 ? tok.slice(0, eq) : tok
    if (OWN_BOOL_FLAGS.has(keyPart) && eq < 0) {
      own.push(tok)
      i++
      continue
    }
    if (OWN_VALUE_FLAGS.has(keyPart)) {
      if (eq >= 0) {
        own.push(tok)
        i++
      } else {
        const v = rest[i + 1]
        if (v === undefined) die(`${tok} requires a value`)
        own.push(tok, v)
        i += 2
      }
      continue
    }
    if ((tok.startsWith('-') || tok.startsWith('+')) && tok.length > 1) {
      // Unknown flag → fzf. Value-bearing fzf flags must use `--k=v`
      // form (or sit after `--`), since we can't tell value flags from
      // boolean ones without an exhaustive list.
      fzfPassthrough.push(tok)
      i++
      continue
    }
    positionals.push(tok)
    i++
  }

  let ownValues: Record<string, string | boolean | undefined>
  try {
    const result = nodeParseArgs({
      args: own,
      options: {
        'no-transcript': { type: 'boolean' },
        action: { type: 'string' },
        agent: { type: 'string' },
        dump: { type: 'boolean' },
      },
      allowPositionals: false,
      strict: true,
    })
    ownValues = result.values as Record<string, string | boolean | undefined>
  } catch (e) {
    die((e as Error).message)
  }

  let action: Args['action'] | null = null
  if (typeof ownValues.action === 'string') {
    if (!(VALID_ACTIONS as readonly string[]).includes(ownValues.action)) {
      die(`--action must be one of: ${VALID_ACTIONS.join(', ')} (got: '${ownValues.action}')`)
    }
    action = ownValues.action as Args['action']
  }

  // Default: just resume — the resume action already cds into the
  // session's cwd before exec. Users who want raw output for shell
  // composition can pass --action id|both.
  if (action === null) action = 'resume'

  return {
    includeBody: ownValues['no-transcript'] !== true,
    action,
    agents: parseAgentList(typeof ownValues.agent === 'string' ? ownValues.agent : undefined),
    rootCwd,
    query: positionals.join(' '),
    dump: ownValues.dump === true,
    fzfPassthrough,
  }
}

function printHelp() {
  const noClip = clipboardShellPipeline() ? '' : `\n  (no clipboard backend found; install pbcopy/wl-copy/xclip/xsel for ctrl-y)`
  console.log(`ccresume ${VERSION} — fzf tree picker for Claude Code, Codex, Gemini, and agy sessions

Usage:
  ccresume [options] [query] [-- ...fzf args]

ccresume options:
  --no-transcript        skip transcript-body indexing (faster, metadata only)
  --agent <list>         agent(s) to scan: all, claude, codex, gemini, agy
                         comma-separated list accepted (default: all)
  --cwd[=PATH]           only sessions started in PATH (default: current
                         directory); exact match, no subdirectories
  --action <kind>        what to do with the selection (default: 'resume')
                         kinds: resume | id | path | cwd | both | copy
                                resume → cd to cwd, exec matching agent resume command
                                both   → "<cwd><TAB><id>"
  --dump                 print the tree TSV fed to fzf, then exit
  --version              print version
  -h, --help             show this help

Pass-through to fzf:
  Any unknown flag is forwarded to fzf verbatim. fzf options that take
  a value must use --flag=value form (or sit after \`--\`), because
  ccresume can't tell unfamiliar value flags from boolean ones.
  The preview layout is auto-selected from terminal width/height unless
  you pass --preview-window explicitly.

  Examples:
    ccresume --agent=codex
    ccresume --agent=claude,codex "query"
    ccresume --cwd                        # only this directory's sessions
    ccresume --preview-window=down:70%:wrap
    ccresume --height=80% --layout=default
    ccresume --bind=ctrl-r:reload(echo)
    ccresume --exact                      # exact-match only
    ccresume --algo=v1                    # faster, less smart matching
    ccresume --no-mouse                   # disable mouse
    ccresume "query" -- --color=bw        # everything after -- is fzf

fzf env vars are respected unchanged:
  FZF_DEFAULT_OPTS       applied as usual
  FZF_DEFAULT_COMMAND    unused (we provide our own stdin)

Resume command env vars:
  CCRESUME_CLAUDE_RESUME  default: claude --resume {id}
  CCRESUME_CODEX_RESUME   default: codex resume {id}
  CCRESUME_GEMINI_RESUME  default: gemini --resume {id}
  CCRESUME_AGY_RESUME     default: agy --conversation {id}

  Values are bash command templates. They must contain {id}, which is
  passed safely as "$1" when executed via bash -lc.
  Example: CCRESUME_CLAUDE_RESUME='http_proxy=http://127.0.0.1:7890 claude --resume {id}'

Default bindings (override with --bind=key:action):
  enter    dir toggle/more +10/select double-click dir toggle/more +10/select
  ctrl-y   copy id         ctrl-/       flip preview position
  alt-t    toggle preview: filtered ↔ full
  esc      abort${noClip}

Search syntax (fzf default):
  foo bar      AND match             !word         must not contain
  'exact       exact substring       ^prefix       prefix match
  suffix$      suffix match          a | b         OR within a token

Preview scroll:
  mousewheel        scroll preview (default; terminal-dependent)
  shift-↑ / ↓       one line
  PgUp / PgDn       one screen

Session preview:
  uses bat/batcat for Markdown rendering when installed

Shell composition (use --action to get raw output instead of resuming):
  claude --resume "$(ccresume --action id)"             # print id only
  read cwd id <<< "$(ccresume --action both)"           # cd "$cwd" && claude --resume "$id"

Note: don't pass \`-q\` to ccresume; bare positionals are the query.

Internal subcommands (used by fzf bindings, do not invoke directly):
  ccresume preview-item <stateFile> <type> <key> <sessionId> <path> <agent>
  ccresume preview-layout
  ccresume render-tree <stateFile>
  ccresume tree-enter <stateFile> <type> <key>
  ccresume tree-copy <type> <sessionId>
  ccresume toggle-mode`)
}

// ── launcher ─────────────────────────────────────────────────────────────────
async function runLauncher(args: Args) {
  const rows = await collectRows(args.agents, args.includeBody, args.rootCwd)
  if (rows.length === 0) {
    const scope = args.rootCwd ? ` in ${shortenCwd(args.rootCwd)}` : ''
    console.error(`no sessions found for agent(s): ${args.agents.join(',')}${scope}`)
    exit(1)
  }

  // Per-invocation state file in tmpdir keeps concurrent pickers from
  // fighting over the same mode/tree state. /tmp is auto-cleaned by
  // the OS; we still unlink on exit for tidiness.
  const sessionToken = Math.random().toString(36).slice(2, 10)
  const previewStateFile = join(tmpdir(), `ccresume-preview-${sessionToken}`)
  const treeStateFile = join(tmpdir(), `ccresume-tree-${sessionToken}.json`)
  const searchFile = join(tmpdir(), `ccresume-search-${sessionToken}.tsv`)
  const groups = groupRowsByCwd(rows)
  const currentBranches = await currentBranchesByCwd(groups.map(g => g.cwd))
  await Bun.write(searchFile, rows.map(r => `${sessionSearchText(r)}\t${r.sessionId}`).join('\n'))
  const treeState: TreeState = {
    version: TREE_STATE_VERSION,
    rows: rows.map(r => ({ ...r, body: '' })),
    searchFile,
    dirLimits: {},
    collapsedDirs: {},
    searchFzfArgs: extractSearchFzfArgs(args.fzfPassthrough),
    currentBranches,
  }
  await writeTreeState(treeStateFile, treeState)

  const tsv = await renderTreeTsv(treeState, args.query)
  if (args.dump) {
    if (tsv) stdout.write(tsv + '\n')
    try {
      await unlink(treeStateFile)
    } catch {}
    try {
      await unlink(searchFile)
    } catch {}
    return
  }

  const renderCmd = renderTreeCommand(treeStateFile)
  const enterCmd = `${SELF_INVOCATION} tree-enter ${shellQuote(treeStateFile)} {2} {3}`
  const copyCmd = `${SELF_INVOCATION} tree-copy {2} {4}`
  const previewCmd = `${SELF_INVOCATION} preview-item ${shellQuote(treeStateFile)} {2} {3} {4} {5} {7}`
  const previewLayoutCmd = `${SELF_INVOCATION} preview-layout`
  const toggleCmd = `${SELF_INVOCATION} toggle-mode`
  const userPreviewWindow = hasFzfOption(args.fzfPassthrough, '--preview-window')

  // Defaults appear BEFORE pass-through so user flags win (fzf is
  // last-wins for most flags).
  const defaultFzfArgs: string[] = [
    '--disabled',
    '--ansi',
    '--delimiter=\t',
    '--with-nth=1',
    '--accept-nth=4,5,6,7',
    '--track',
    '--no-hscroll',
    '--ellipsis=',
    '--height=100%',
    '--layout=reverse',
    '--info=inline',
    '--prompt=tree> ',
    '--preview', previewCmd,
    '--preview-window', autoPreviewWindow(Number(process.stdout.columns || 0), Number(process.stdout.rows || 0)),
    `--bind=change:reload(${renderCmd})`,
    `--bind=enter:transform(${enterCmd})`,
    `--bind=double-click:transform(${enterCmd})`,
    // down,67% → preview takes the bottom 2/3, list the top 1/3.
    `--bind=ctrl-/:change-preview-window(${PREVIEW_DOWN}|hidden|${PREVIEW_RIGHT})`,
    `--bind=alt-t:execute-silent(${toggleCmd})+refresh-preview`,
    // vim-style preview paging. Overrides fzf's default ctrl-b/ctrl-f
    // (backward-char/forward-char in the query); the ←/→ arrows still
    // move the query cursor.
    '--bind=ctrl-b:preview-page-up,ctrl-f:preview-page-down',
    '--header',
    `${groups.length} dirs · ${rows.length} sessions · ${args.agents.join(',')}${args.rootCwd ? ` · cwd:${shortenCwd(args.rootCwd)}` : ''} · enter/double-click [+${DIR_LIMIT_STEP}]/select · ctrl-y copy · ctrl-b/f scroll · ctrl-/ preview · alt-t full/filtered`,
  ]

  if (!userPreviewWindow) {
    defaultFzfArgs.push(
      `--bind=start:transform(${previewLayoutCmd})`,
      `--bind=resize:transform(${previewLayoutCmd})`,
    )
  }

  if (clipboardShellPipeline()) defaultFzfArgs.push(`--bind=ctrl-y:transform(${copyCmd})`)

  const fzfArgs = [...defaultFzfArgs, ...args.fzfPassthrough]
  if (args.query) fzfArgs.push('-q', args.query)

  // We don't touch FZF_DEFAULT_OPTS — user's dotfile defaults apply.
  const env = { ...process.env, CCRESUME_STATE_FILE: previewStateFile }

  try {
    const fzf = Bun.spawn(['fzf', ...fzfArgs], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
      env,
    })
    fzf.stdin.write(tsv)
    await fzf.stdin.end()

    const out = await new Response(fzf.stdout).text()
    const code = await fzf.exited
    if (code !== 0 || !out.trim()) exit(code)

    const [sessionId, path, sessionCwd = '', agentRaw = 'claude'] = out.trim().split('\t')
    if (!sessionId) exit(1)
    const agent = parseAgentKind(agentRaw) || 'claude'

    switch (args.action) {
      case 'id':
        stdout.write(sessionId + '\n')
        break
      case 'path':
        stdout.write(path + '\n')
        break
      case 'cwd':
        stdout.write(sessionCwd + '\n')
        break
      case 'both':
        stdout.write(`${sessionCwd}\t${sessionId}\n`)
        break
      case 'copy': {
        const cmd = findClipboardArgv()
        if (!cmd) die('no clipboard backend (install pbcopy/wl-copy/xclip/xsel)')
        Bun.spawn(cmd, { stdin: new Response(sessionId).body! })
        console.error(`copied: ${sessionId}`)
        break
      }
      case 'resume': {
        let cmd: string[]
        try {
          cmd = resumeArgv(agent, sessionId!)
        } catch (e) {
          die((e as Error).message)
        }
        let spawnCwd: string | undefined
        if (sessionCwd) {
          try {
            if ((await stat(sessionCwd)).isDirectory()) spawnCwd = sessionCwd
          } catch {}
        }
        Bun.spawnSync(cmd, {
          cwd: spawnCwd,
          stdio: ['inherit', 'inherit', 'inherit'],
        })
        break
      }
    }
  } finally {
    try {
      await unlink(previewStateFile)
    } catch {}
    try {
      await unlink(treeStateFile)
    } catch {}
    try {
      await unlink(searchFile)
    } catch {}
  }
}

// ── preview ──────────────────────────────────────────────────────────────────
export function tokenize(q: string): string[] {
  return q
    .split(/\s+/)
    .filter(Boolean)
    .map(t => t.replace(/^['"]|['"]$/g, '').replace(/^[!^]/, ''))
    .filter(t => t.length > 0)
}

export function highlight(text: string, tokens: string[]): string {
  if (tokens.length === 0) return text
  const re = new RegExp(
    '(' + tokens.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')',
    'gi',
  )
  return text.replace(re, m => HL + m + RESET)
}

export function hasMatch(text: string, tokens: string[]): boolean {
  if (tokens.length === 0) return false
  const lower = text.toLowerCase()
  return tokens.every(t => lower.includes(t.toLowerCase()))
}

type PreviewMode = 'filter' | 'full'

function stateFilePath(): string {
  // Set by the launcher per-invocation. Fall back to a global path if
  // someone runs the preview subcommand directly (which they
  // shouldn't, but we don't want to crash).
  return process.env.CCRESUME_STATE_FILE || join(homedir(), '.cache', 'ccresume', 'preview-mode')
}

async function readPreviewMode(): Promise<PreviewMode> {
  try {
    const v = (await Bun.file(stateFilePath()).text()).trim()
    return v === 'full' ? 'full' : 'filter'
  } catch {
    return 'filter'
  }
}

async function runToggleMode() {
  const f = stateFilePath()
  await mkdir(dirname(f), { recursive: true })
  await Bun.write(f, (await readPreviewMode()) === 'filter' ? 'full' : 'filter')
}

async function readPreviewSession(agent: AgentKind, path: string, sessionIdHint = ''): Promise<{ row: SessionRow; messages: TranscriptMessage[] }> {
  if (agent === 'claude') {
    const st = await stat(path)
    const entries = await readAllEntries(path)
    return { row: buildRow(entries, path, st, true), messages: claudeMessagesFromEntries(entries) }
  }
  if (agent === 'codex') {
    const st = await stat(path)
    const [entries, index] = await Promise.all([readAllEntries(path), readCodexThreadIndex()])
    return { row: buildCodexRow(entries, path, st, true, index), messages: codexMessagesFromEntries(entries) }
  }
  if (agent === 'gemini') {
    const st = await stat(path)
    const [chat, cwd] = await Promise.all([readGeminiChat(path), geminiProjectCwd(path)])
    return { row: buildGeminiRow(chat, path, cwd, st, true), messages: chat.messages }
  }
  const sessionId = sessionIdHint || fileId(path)
  const summary = readAgyConversationIndex().get(sessionId)
  const resolvedPath = path && path !== AGY_SUMMARIES_DB
    ? path
    : (await resolveAgyConversationPath(sessionId, summary?.appDataDir)) || path
  const fallbackStat = {
    mtimeMs: summary?.lastModifiedTime || 0,
    birthtimeMs: summary?.lastModifiedTime || 0,
    size: 0,
  }
  const st = resolvedPath ? await stat(resolvedPath).catch(() => fallbackStat) : fallbackStat
  const [cwdById, historyById] = await Promise.all([readAgyLastConversationCwds(), readAgyHistoryPrompts()])
  const data = await readAgySessionData(resolvedPath, historyById.get(sessionId) || [], summary, true)
  return {
    row: buildAgyRow(data.messages, resolvedPath, summary?.cwd || cwdById.get(sessionId) || data.cwd, st, true, data.title, summary),
    messages: data.messages,
  }
}

async function runPreview(sessionId: string, path: string, query: string, agent: AgentKind) {
  // fzf passes empty {1}/{2} when no row is focused (e.g. 0 matches).
  if (!sessionId || !path) {
    await writeMarkdownPreview(DIM + '(no session selected — refine your query)' + RESET)
    return
  }
  const tokens = tokenize(query)
  const mode = await readPreviewMode()

  let row: SessionRow
  let messages: TranscriptMessage[]
  try {
    ;({ row, messages } = await readPreviewSession(agent, path, sessionId))
  } catch (e) {
    await writeMarkdownPreview(DIM + `(can't read ${path}: ${(e as Error).message})` + RESET)
    return
  }
  const out: string[] = []

  const modeLabel =
    mode === 'full'
      ? `${DIM}[mode:${RESET} ${YELLOW}full${RESET}${DIM} · alt-t for filtered]${RESET}`
      : `${DIM}[mode:${RESET} ${GREEN}filtered${RESET}${DIM} · alt-t for full]${RESET}`

  const titleLine =
    DIM + '[' + row.agentLabel + '] ' + RESET +
    BOLD + (row.title || '(untitled)') + RESET +
    (row.isAutonomous ? '  ' + DIM + '(autonomous)' + RESET : '') +
    '  ' + modeLabel
  const prLine = row.prNumber
    ? `${DIM}pr:${RESET}     ${GREEN}#${row.prNumber}${RESET}` +
      (row.prRepository ? ` ${DIM}${row.prRepository}${RESET}` : '') +
      (row.prUrl ? `  ${DIM}${row.prUrl}${RESET}` : '')
    : ''
  const summaryLine = row.summary && row.summary !== row.customTitle
    ? `${DIM}summary:${RESET} ${clip(row.summary, 200)}`
    : ''
  const header = [
    titleLine,
    `${DIM}id:${RESET}     ${sessionId}`,
    `${DIM}agent:${RESET}  ${row.agentLabel}`,
    row.cwd ? `${DIM}cwd:${RESET}    ${MAGENTA}${shortenCwd(row.cwd)}${RESET}` : '',
    `${DIM}branch:${RESET} ${CYAN}${row.branch || '-'}${RESET}`,
    row.tag ? `${DIM}tag:${RESET}    ${YELLOW}#${row.tag}${RESET}` : '',
    prLine,
    row.agentSetting ? `${DIM}model:${RESET}  ${row.agentSetting}` : '',
    row.customTitle ? `${DIM}title:${RESET}  ${row.customTitle}` : '',
    summaryLine,
    `${DIM}meta:${RESET}   ${row.messageCount}msg · ${formatBytes(row.size)} · ${formatAge(row.lastActivity)} ago`,
  ]
    .filter(Boolean)
    .map(s => highlight(s, tokens))
    .join('\n')

  out.push(header)
  out.push(DIM + '─'.repeat(60) + RESET)

  const showAll = mode === 'full' || tokens.length === 0
  let bytes = 0
  let printed = 0
  let scanned = 0
  let matched = 0

  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'info') continue
    scanned++
    const txt = m.text
    if (!txt) continue
    const isMatch = tokens.length > 0 && hasMatch(txt, tokens)
    if (isMatch) matched++

    let body: string
    if (showAll) {
      const clipped = txt.length > 4000 ? txt.slice(0, 4000) + DIM + '…' + RESET : txt
      body = highlight(clipped, tokens)
    } else {
      if (!isMatch) continue
      body = highlight(snippetAroundMatches(txt, tokens), tokens)
    }

    printed++
    bytes += body.length
    const role = m.role === 'user'
      ? GREEN + '▸ user' + RESET
      : m.role === 'assistant'
        ? CYAN + '▸ asst' + RESET
        : YELLOW + '▸ info' + RESET
    const tsMs = parseTimeMs(m.timestamp)
    const ts = tsMs
      ? DIM + ' ' + new Date(tsMs).toISOString().slice(11, 19) + RESET
      : ''
    out.push(`\n${role}${ts}`)
    out.push(body)

    if (bytes > PREVIEW_MAX_BODY) {
      out.push(DIM + `\n…truncated (>${formatBytes(PREVIEW_MAX_BODY)})` + RESET)
      break
    }
  }

  if (printed === 0 && tokens.length === 0) {
    out.push(DIM + '\nno readable message body was found for this session' + RESET)
    if (row.agent === 'agy') {
      out.push(DIM + 'agy stores some older conversations in opaque local blobs; history prompts are shown when available' + RESET)
    }
  }

  if (tokens.length > 0) {
    if (showAll) {
      out.push(DIM + `\n${matched} of ${printed} messages contain query` + RESET)
    } else if (printed === 0) {
      out.push(DIM + `\nno message body matches "${query}" (matched on metadata)` + RESET)
      out.push(DIM + `press alt-t to view full transcript` + RESET)
    } else {
      out.push(DIM + `\n${printed}/${scanned} messages matched · alt-t for full` + RESET)
    }
  }

  await writeMarkdownPreview(out.join('\n') + '\n')
}

export function snippetAroundMatches(text: string, tokens: string[], contextChars = 200): string {
  if (tokens.length === 0) return text.slice(0, contextChars * 2)
  const lower = text.toLowerCase()
  const segments: Array<[number, number]> = []
  for (const t of tokens) {
    const needle = t.toLowerCase()
    let from = 0
    while (true) {
      const i = lower.indexOf(needle, from)
      if (i === -1) break
      segments.push([Math.max(0, i - contextChars), Math.min(text.length, i + needle.length + contextChars)])
      from = i + needle.length
    }
  }
  if (segments.length === 0) return text.slice(0, contextChars * 2)
  segments.sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = [segments[0]!]
  for (let i = 1; i < segments.length; i++) {
    const last = merged[merged.length - 1]!
    const cur = segments[i]!
    if (cur[0] <= last[1]) last[1] = Math.max(last[1], cur[1])
    else merged.push(cur)
  }
  return merged
    .map(([a, b], idx) => {
      const pre = a > 0 && idx === 0 ? DIM + '…' + RESET : ''
      const post = b < text.length ? DIM + '…' + RESET : ''
      return pre + text.slice(a, b) + post
    })
    .join(DIM + '\n  ⋯\n' + RESET)
}

// ── entrypoint ───────────────────────────────────────────────────────────────
if (import.meta.main) {
  const sub = userArgs[0]
  if (sub === 'preview') {
    const [, sessionId, path, agentRaw, ...queryParts] = userArgs
    await runPreview(sessionId!, path!, queryParts.join(' '), parseAgentKind(agentRaw || '') || 'claude')
  } else if (sub === 'preview-item') {
    const [, stateFile, type, key, sessionId, path, agent] = userArgs
    await runPreviewItem(stateFile!, type || '', key || '', sessionId || '', path || '', agent || '')
  } else if (sub === 'preview-layout') {
    await runPreviewLayout()
  } else if (sub === 'render-tree') {
    const [, stateFile] = userArgs
    await runRenderTree(stateFile!)
  } else if (sub === 'tree-enter') {
    const [, stateFile, type, key] = userArgs
    await runTreeEnter(stateFile!, type || '', key || '')
  } else if (sub === 'tree-copy') {
    const [, type, sessionId] = userArgs
    await runTreeCopy(type || '', sessionId || '')
  } else if (sub === 'toggle-mode') {
    await runToggleMode()
  } else {
    await runLauncher(parseArgs(userArgs))
  }
}
