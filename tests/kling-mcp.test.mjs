import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createAuthUrlDetector,
  createLineAccumulator,
  evaluateMcpServerStatus,
  isLaunchMatchingEndpoint,
  isTrustedAuthUrl,
  isValidKlingMcpRegion,
  maskOAuthUrl,
  parseTrailingJson,
  stripAnsi
} from '../src/main/services/kling-mcp.ts'

test('stripAnsi and parseTrailingJson tolerate ANSI codes and split JSON chunks', () => {
  const ansi =
    '\u001b[32mStarting check...\u001b[0m\n{"ok":true,"servers":[{"name":"kling-ai","ok":true}]}'
  assert.equal(stripAnsi('\u001b[36mhello\u001b[0m'), 'hello')
  const parsed = parseTrailingJson(ansi)
  assert.deepEqual(parsed, { ok: true, servers: [{ name: 'kling-ai', ok: true }] })
})

test('createLineAccumulator preserves URLs split across arbitrary chunks', () => {
  const acc = createLineAccumulator()
  const lines = []
  acc.push('Open this url to authorize:\nhttps://kling.ai/auth/authorize?client_id=abc', (l) =>
    lines.push(l)
  )
  acc.push('&state=secret_state&code_challenge=xyz\n', (l) => lines.push(l))
  acc.flush((l) => lines.push(l))
  assert.deepEqual(lines, [
    'Open this url to authorize:',
    'https://kling.ai/auth/authorize?client_id=abc&state=secret_state&code_challenge=xyz'
  ])
})

test('isLaunchMatchingEndpoint compares HTTP origin for origin-only launch output', () => {
  assert.equal(isLaunchMatchingEndpoint('https://kling.ai', 'https://kling.ai/mcp/plugin'), true)
  assert.equal(
    isLaunchMatchingEndpoint('https://klingai.com', 'https://klingai.com/mcp/plugin'),
    true
  )
  assert.equal(
    isLaunchMatchingEndpoint('https://kling.ai', 'https://klingai.com/mcp/plugin'),
    false
  )
  assert.equal(
    isLaunchMatchingEndpoint('https://kling.ai/mcp/other', 'https://kling.ai/mcp/plugin'),
    false
  )
})

test('evaluateMcpServerStatus distinguishes authorized, pending, and failed states', () => {
  assert.deepEqual(
    evaluateMcpServerStatus(
      {
        name: 'kling-ai',
        enabled: true,
        ok: true,
        launch: 'https://kling.ai',
        authStatus: { state: 'authorized' }
      },
      'https://kling.ai/mcp/plugin'
    ),
    { state: 'authorized' }
  )
  assert.equal(
    evaluateMcpServerStatus(
      {
        name: 'kling-ai',
        enabled: true,
        ok: false,
        launch: 'https://kling.ai',
        authStatus: { state: 'pending', requiresAuthorization: true }
      },
      'https://kling.ai/mcp/plugin'
    ).state,
    'pending'
  )
  assert.equal(
    evaluateMcpServerStatus(
      {
        name: 'kling-ai',
        enabled: false,
        ok: false,
        launch: 'https://kling.ai',
        authStatus: { state: 'authorized' }
      },
      'https://kling.ai/mcp/plugin'
    ).state,
    'failed'
  )
})

test('auth URL security restricts origins and masks sensitive query parameters', () => {
  assert.equal(isTrustedAuthUrl('https://kling.ai/auth/authorize?state=abc'), true)
  assert.equal(isTrustedAuthUrl('http://kling.ai/auth/authorize'), false)
  assert.equal(isTrustedAuthUrl('https://evil.example/auth/authorize'), false)

  const masked = maskOAuthUrl(
    'https://kling.ai/auth/authorize?client_id=pub&state=s3cret&code=c0de&code_challenge=chal'
  )
  assert.match(masked, /client_id=pub/)
  assert.match(masked, /state=\*\*\*/)
  assert.match(masked, /code=\*\*\*/)
  assert.match(masked, /code_challenge=\*\*\*/)

  const opened = []
  const detector = createAuthUrlDetector(null, true, async (u) => {
    opened.push(u)
  })
  detector('https://evil.example/auth/authorize?client_id=1')
  assert.equal(opened.length, 0)
  detector('https://kling.ai/auth/authorize?client_id=1&state=s1')
  assert.deepEqual(opened, ['https://kling.ai/auth/authorize?client_id=1&state=s1'])

  assert.equal(isValidKlingMcpRegion('global'), true)
  assert.equal(isValidKlingMcpRegion('cn'), true)
  assert.equal(isValidKlingMcpRegion('eu'), false)
})
