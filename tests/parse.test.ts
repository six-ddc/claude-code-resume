import { describe, expect, test } from 'bun:test'
import {
  encodeCwd,
  stripDisplayTags,
  unwrapPromptEnvelopes,
  tokenize,
  hasMatch,
  highlight,
  snippetAroundMatches,
  shortenCwd,
  buildRow,
  buildCodexRow,
  buildGeminiRow,
  readAllEntries,
  findClipboardArgv,
  findBatArgv,
  resumeArgv,
  resumeArgvFromTemplate,
  protobufStrings,
  agyHistoryConversationId,
  agyTranscriptEntryMessages,
  agyTranscriptEntryCwd,
  VERSION,
} from '../src/claude-code-resume.ts'
import { writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// encodeCwd mirrors Claude Code's sanitizePath(). If this test breaks,
// the upstream rule changed and the picker won't find sessions until
// encodeCwd() is updated to match.
describe('encodeCwd', () => {
  test('replaces slashes with dashes', () => {
    expect(encodeCwd('/Users/foo/Code')).toBe('-Users-foo-Code')
  })
  test('replaces every non-alphanumeric', () => {
    expect(encodeCwd('/foo bar/baz.dir')).toBe('-foo-bar-baz-dir')
  })
  test('keeps digits + letters', () => {
    expect(encodeCwd('/a1B2C3')).toBe('-a1B2C3')
  })
  test('handles dotted names', () => {
    expect(encodeCwd('/x/.claude/projects')).toBe('-x--claude-projects')
  })
})

describe('stripDisplayTags', () => {
  test('removes lowercase tag blocks', () => {
    expect(stripDisplayTags('<tick>auto</tick>\nreal text')).toBe('real text')
  })
  test('falls back to original when everything is tags (default)', () => {
    expect(stripDisplayTags('<command-name>/foo</command-name>')).toBe(
      '<command-name>/foo</command-name>',
    )
  })
  test('allowEmpty returns empty for fully-tagged input', () => {
    expect(stripDisplayTags('<command-name>/foo</command-name>', true)).toBe('')
  })
  test('leaves JSX/HTML tags alone (uppercase first char)', () => {
    expect(stripDisplayTags('fix the <Button> please')).toBe('fix the <Button> please')
  })
  test('strips multiple adjacent blocks without merging', () => {
    expect(stripDisplayTags('<a>1</a><b>2</b>tail', true)).toBe('tail')
  })
})

describe('tokenize', () => {
  test('splits on whitespace and drops empties', () => {
    expect(tokenize('  foo   bar ')).toEqual(['foo', 'bar'])
  })
  test('strips fzf operator prefixes and quotes', () => {
    expect(tokenize("!skip ^prefix 'exact")).toEqual(['skip', 'prefix', 'exact'])
  })
  test('returns empty array for blank input', () => {
    expect(tokenize('')).toEqual([])
    expect(tokenize('   ')).toEqual([])
  })
})

describe('hasMatch', () => {
  test('requires all tokens (AND)', () => {
    expect(hasMatch('the quick brown fox', ['quick', 'fox'])).toBe(true)
    expect(hasMatch('the quick brown fox', ['quick', 'cat'])).toBe(false)
  })
  test('case-insensitive', () => {
    expect(hasMatch('Hello World', ['hello', 'WORLD'])).toBe(true)
  })
  test('empty token list returns false (no query → no match flag)', () => {
    expect(hasMatch('anything', [])).toBe(false)
  })
})

describe('highlight', () => {
  test('wraps tokens in ANSI', () => {
    const out = highlight('foo bar', ['foo'])
    expect(out).toContain('\x1b[1;30;43m')
    expect(out).toContain('foo')
    expect(out).toContain('\x1b[0m')
  })
  test('escapes regex metacharacters in tokens', () => {
    // a literal '.' shouldn't match every character
    expect(highlight('abc.def', ['.'])).toContain('.')
    expect(highlight('abc.def', ['.']).split('\x1b[1;30;43m').length - 1).toBe(1)
  })
  test('no tokens → identity', () => {
    expect(highlight('hello', [])).toBe('hello')
  })
})

describe('snippetAroundMatches', () => {
  test('returns context window around a match', () => {
    const text = 'a'.repeat(100) + 'NEEDLE' + 'b'.repeat(100)
    const out = snippetAroundMatches(text, ['NEEDLE'], 10)
    expect(out).toContain('NEEDLE')
    expect(out.length).toBeLessThan(text.length)
  })
  test('merges overlapping segments', () => {
    const text = 'NEEDLE NEEDLE NEEDLE'
    const out = snippetAroundMatches(text, ['NEEDLE'], 50)
    expect(out).toContain('NEEDLE NEEDLE NEEDLE')
  })
  test('no tokens → leading slice', () => {
    expect(snippetAroundMatches('abcdef', [], 2)).toBe('abcd')
  })
})

describe('shortenCwd', () => {
  test('collapses HOME prefix', () => {
    const home = process.env.HOME
    if (!home) return
    expect(shortenCwd(`${home}/foo`)).toBe('~/foo')
    expect(shortenCwd(home)).toBe('~')
  })
  test('keeps non-home paths', () => {
    expect(shortenCwd('/opt/proj')).toBe('/opt/proj')
  })
  test('empty in → empty out', () => {
    expect(shortenCwd('')).toBe('')
  })
})

describe('unwrapPromptEnvelopes', () => {
  test('unwraps unknown envelope tags (veeclaw-style)', () => {
    expect(
      unwrapPromptEnvelopes('<message sender="ou_abc" role="initiator" time="2026-07-30T09:42:28Z">你好</message>'),
    ).toBe('你好')
  })
  test('keeps command chrome hidden', () => {
    expect(unwrapPromptEnvelopes('<command-name>/compact</command-name>')).toBe('')
    expect(unwrapPromptEnvelopes('<system-reminder>noise</system-reminder>')).toBe('')
    expect(unwrapPromptEnvelopes('<tick>auto</tick>')).toBe('')
  })
  test('joins multiple envelopes, skipping chrome ones', () => {
    expect(
      unwrapPromptEnvelopes('<message>hi</message><system-reminder>x</system-reminder><message>again</message>'),
    ).toBe('hi again')
  })
  test('unwraps nested fully-tagged content', () => {
    expect(unwrapPromptEnvelopes('<outer><message>inner</message></outer>')).toBe('inner')
  })
  test('plain text has no envelopes', () => {
    expect(unwrapPromptEnvelopes('just text')).toBe('')
  })
})

describe('readAllEntries + buildRow', () => {
  test('envelope-wrapped prompts surface instead of being dropped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-code-resume-test-'))
    const file = join(dir, '00000000-0000-0000-0000-000000000005.jsonl')
    const lines = [
      JSON.stringify({ type: 'queue-operation' }),
      JSON.stringify({
        type: 'user',
        message: { content: '<message sender="ou_abc" role="initiator" time="2026-07-30T09:42:28Z">你好</message>' },
        cwd: '/Users/x/.veeclaw',
        timestamp: '2026-07-30T09:42:29.000Z',
      }),
      // Empty last-prompt entries (as veeclaw writes them) must not
      // shadow the envelope fallback.
      JSON.stringify({ type: 'last-prompt', lastPrompt: '' }),
    ]
    await writeFile(file, lines.join('\n'), 'utf8')
    try {
      const entries = await readAllEntries(file)
      const row = buildRow(entries, file, { mtimeMs: 1_000, birthtimeMs: 500, size: 10 }, false)
      expect(row.firstPrompt).toBe('你好')
      expect(row.title).toBe('你好')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('command-chrome-only sessions still produce no firstPrompt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-code-resume-test-'))
    const file = join(dir, '00000000-0000-0000-0000-000000000006.jsonl')
    const lines = [
      JSON.stringify({
        type: 'user',
        message: { content: '<command-name>/compact</command-name>' },
      }),
    ]
    await writeFile(file, lines.join('\n'), 'utf8')
    try {
      const entries = await readAllEntries(file)
      const row = buildRow(entries, file, { mtimeMs: 1_000, birthtimeMs: 500, size: 10 }, false)
      expect(row.firstPrompt).toBe('')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('parses a tiny session file and produces a row', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-code-resume-test-'))
    const file = join(dir, '00000000-0000-0000-0000-000000000001.jsonl')
    const lines = [
      JSON.stringify({ type: 'summary', summary: 'a summary' }),
      JSON.stringify({
        type: 'user',
        message: { content: 'hello world' },
        cwd: '/some/cwd',
        gitBranch: 'main',
        timestamp: '2025-01-01T00:00:00.000Z',
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'hi there' }] },
      }),
      JSON.stringify({ type: 'tag', tag: 'spike' }),
    ]
    await writeFile(file, lines.join('\n'), 'utf8')

    try {
      const entries = await readAllEntries(file)
      expect(entries.length).toBe(4)
      const row = buildRow(
        entries,
        file,
        { mtimeMs: 1_000, birthtimeMs: 500, size: 1234 },
        true,
      )
      expect(row.sessionId).toBe('00000000-0000-0000-0000-000000000001')
      expect(row.agent).toBe('claude')
      expect(row.agentLabel).toBe('claude')
      // Title precedence: agentName > customTitle > aiTitle > summary >
      // firstPrompt — so summary wins here.
      expect(row.title).toBe('a summary')
      expect(row.firstPrompt).toBe('hello world')
      expect(row.cwd).toBe('/some/cwd')
      expect(row.branch).toBe('main')
      expect(row.tag).toBe('spike')
      expect(row.messageCount).toBe(2)
      expect(row.body).toContain('hello world')
      expect(row.body).toContain('hi there')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('lastActivity is the newest entry timestamp (any type)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-code-resume-test-'))
    const file = join(dir, '00000000-0000-0000-0000-000000000003.jsonl')
    const lines = [
      JSON.stringify({
        type: 'user',
        message: { content: 'first' },
        timestamp: '2025-01-01T00:00:00.000Z',
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'reply' }] },
        timestamp: '2025-01-01T01:00:00.000Z',
      }),
      // A non-message entry written last carries the newest timestamp.
      JSON.stringify({ type: 'tag', tag: 't', timestamp: '2025-01-01T02:00:00.000Z' }),
    ]
    await writeFile(file, lines.join('\n'), 'utf8')
    try {
      const entries = await readAllEntries(file)
      const row = buildRow(entries, file, { mtimeMs: 1_000, birthtimeMs: 500, size: 10 }, false)
      // Newest wins over file mtime (1_000) and over earlier messages.
      expect(row.lastActivity).toBe(Date.parse('2025-01-01T02:00:00.000Z'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('lastActivity falls back to file mtime when no entry has a timestamp', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-code-resume-test-'))
    const file = join(dir, '00000000-0000-0000-0000-000000000004.jsonl')
    const lines = [
      JSON.stringify({ type: 'summary', summary: 's' }),
      JSON.stringify({ type: 'user', message: { content: 'no ts here' } }),
    ]
    await writeFile(file, lines.join('\n'), 'utf8')
    try {
      const entries = await readAllEntries(file)
      const row = buildRow(entries, file, { mtimeMs: 4_242, birthtimeMs: 500, size: 10 }, false)
      expect(row.lastActivity).toBe(4_242)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('handles BOM and skips malformed lines', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'claude-code-resume-test-'))
    const file = join(dir, '00000000-0000-0000-0000-000000000002.jsonl')
    const content =
      '﻿' +
      JSON.stringify({ type: 'summary', summary: 'ok' }) +
      '\n' +
      'not json garbage\n' +
      JSON.stringify({ type: 'tag', tag: 't' }) +
      '\n'
    await writeFile(file, content, 'utf8')
    try {
      const entries = await readAllEntries(file)
      expect(entries.length).toBe(2)
      expect(entries[0]!.type).toBe('summary')
      expect(entries[1]!.type).toBe('tag')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('multi-agent row builders', () => {
  function varint(n: number): number[] {
    const out: number[] = []
    while (n >= 0x80) {
      out.push((n & 0x7f) | 0x80)
      n = Math.floor(n / 0x80)
    }
    out.push(n)
    return out
  }

  function protoString(field: number, text: string): number[] {
    const body = Array.from(new TextEncoder().encode(text))
    return [...varint((field << 3) | 2), ...varint(body.length), ...body]
  }

  test('protobufStrings extracts nested UTF-8 strings from agy-style blobs', () => {
    const nested = protoString(1, 'assistant reply')
    const nestedBytes = new Uint8Array(nested)
    const blob = new Uint8Array([
      ...varint(8),
      ...varint(14),
      ...protoString(2, 'hello agy'),
      ...varint((3 << 3) | 2),
      ...varint(nestedBytes.length),
      ...nestedBytes,
    ])

    expect(protobufStrings(blob)).toContain('hello agy')
    expect(protobufStrings(blob)).toContain('assistant reply')
  })

  test('agyHistoryConversationId falls back from workspace to last conversation id', () => {
    const workspaceToId = new Map([['/repo', 'agy-session-id']])
    expect(agyHistoryConversationId({ display: 'hi', workspace: '/repo' }, workspaceToId)).toBe('agy-session-id')
    expect(agyHistoryConversationId({ conversationId: 'explicit-id', workspace: '/repo' }, workspaceToId)).toBe('explicit-id')
  })

  test('agyTranscriptEntryMessages maps brain transcript model content to assistant', () => {
    const user = agyTranscriptEntryMessages({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-01-01T00:00:00Z',
      content: '<USER_REQUEST>\nhi\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>',
    })
    const assistant = agyTranscriptEntryMessages({
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-01-01T00:00:01Z',
      content: 'hello from agy',
    })

    expect(user).toEqual([{ role: 'user', text: 'hi', timestamp: '2026-01-01T00:00:00Z' }])
    expect(assistant).toEqual([{ role: 'assistant', text: 'hello from agy', timestamp: '2026-01-01T00:00:01Z' }])
  })

  test('agyTranscriptEntryCwd extracts quoted Cwd from brain tool calls', () => {
    expect(agyTranscriptEntryCwd({
      tool_calls: [{
        name: 'run_command',
        args: { Cwd: '"/Users/me/project"' },
      }],
    })).toBe('/Users/me/project')
  })

  test('buildCodexRow extracts metadata and transcript text', () => {
    const file = '/tmp/rollout-2026-01-01T00-00-00-019e0000-0000-7000-8000-000000000001.jsonl'
    const entries = [
      {
        type: 'session_meta',
        timestamp: '2026-01-01T00:00:00.000Z',
        payload: {
          id: '019e0000-0000-7000-8000-000000000001',
          cwd: '/repo',
          git: { branch: 'main' },
        },
      },
      {
        type: 'turn_context',
        payload: { model: 'gpt-test' },
      },
      {
        type: 'event_msg',
        timestamp: '2026-01-01T00:01:00.000Z',
        payload: { type: 'user_message', message: 'implement codex support' },
      },
      {
        type: 'event_msg',
        timestamp: '2026-01-01T00:02:00.000Z',
        payload: { type: 'agent_message', message: 'done' },
      },
    ]
    const row = buildCodexRow(
      entries,
      file,
      { mtimeMs: 1, birthtimeMs: 1, size: 100 },
      true,
      new Map(),
    )
    expect(row.agent).toBe('codex')
    expect(row.sessionId).toBe('019e0000-0000-7000-8000-000000000001')
    expect(row.title).toBe('implement codex support')
    expect(row.cwd).toBe('/repo')
    expect(row.branch).toBe('main')
    expect(row.agentSetting).toBe('gpt-test')
    expect(row.messageCount).toBe(2)
    expect(row.body).toContain('implement codex support')
    expect(row.lastActivity).toBe(Date.parse('2026-01-01T00:02:00.000Z'))
  })

  test('buildGeminiRow extracts project-scoped session metadata', () => {
    const row = buildGeminiRow(
      {
        meta: {
          sessionId: '11111111-1111-4111-8111-111111111111',
          startTime: '2026-01-01T00:00:00.000Z',
          lastUpdated: '2026-01-01T00:03:00.000Z',
          kind: 'main',
        },
        messages: [
          { role: 'user', text: 'hello gemini', timestamp: '2026-01-01T00:01:00.000Z' },
          { role: 'assistant', text: 'hi', timestamp: '2026-01-01T00:02:00.000Z' },
        ],
      },
      '/tmp/session.jsonl',
      '/repo',
      { mtimeMs: 1, birthtimeMs: 1, size: 200 },
      true,
    )
    expect(row.agent).toBe('gemini')
    expect(row.sessionId).toBe('11111111-1111-4111-8111-111111111111')
    expect(row.title).toBe('hello gemini')
    expect(row.cwd).toBe('/repo')
    expect(row.messageCount).toBe(2)
    expect(row.lastActivity).toBe(Date.parse('2026-01-01T00:03:00.000Z'))
  })
})

describe('resumeArgv', () => {
  test('maps each agent to its native resume command', () => {
    const env = {}
    expect(resumeArgv('claude', 's', env)).toEqual(['claude', '--resume', 's'])
    expect(resumeArgv('codex', 's', env)).toEqual(['codex', 'resume', 's'])
    expect(resumeArgv('gemini', 's', env)).toEqual(['gemini', '--resume', 's'])
    expect(resumeArgv('agy', 's', env)).toEqual(['agy', '--conversation', 's'])
  })

  test('uses per-agent env templates with {id}', () => {
    expect(resumeArgv('codex', 'abc', { CCRESUME_CODEX_RESUME: 'codex resume --profile work {id}' })).toEqual([
      'bash',
      '-lc',
      'codex resume --profile work "$1"',
      'ccresume',
      'abc',
    ])
  })

  test('env templates support leading environment assignments through bash', () => {
    expect(resumeArgv('claude', 'abc', { CCRESUME_CLAUDE_RESUME: 'http_proxy=xxx claude --resume {id}' })).toEqual([
      'bash',
      '-lc',
      'http_proxy=xxx claude --resume "$1"',
      'ccresume',
      'abc',
    ])
  })

  test('resumeArgvFromTemplate requires {id}', () => {
    expect(() => resumeArgvFromTemplate('codex resume', 'abc', 'X')).toThrow('X must contain {id}')
  })
})

describe('findClipboardArgv', () => {
  test('returns null or an argv (platform-dependent)', () => {
    const r = findClipboardArgv()
    expect(r === null || (Array.isArray(r) && r.length > 0)).toBe(true)
  })
})

describe('findBatArgv', () => {
  test('returns null or an argv', () => {
    const r = findBatArgv()
    expect(r === null || (Array.isArray(r) && r.length > 0)).toBe(true)
  })
})

describe('VERSION', () => {
  test('is a semver-shaped string', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/)
  })
})
