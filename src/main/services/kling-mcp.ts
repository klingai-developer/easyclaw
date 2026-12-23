import { spawn } from 'child_process'
import { BrowserWindow, shell } from 'electron'
import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { restartGateway } from './gateway'
import { findBin, getPathEnv } from './path-utils'
import { readWslFile, runInWslStreaming } from './wsl-utils'

export type KlingMcpRegion = 'global' | 'cn'

export interface KlingMcpPreset {
  region: KlingMcpRegion
  pluginSpec: string
  mcpName: string
  mcpUrl: string
  guideUrl: string
  consoleUrl: string
}

export interface KlingMcpStatus {
  installed: boolean
  region?: KlingMcpRegion
  mcpUrl?: string
  mcpAppsEnabled?: boolean
}

export interface KlingMcpSetupResult {
  success: boolean
  partialSuccess?: boolean
  warnings?: string[]
  region: KlingMcpRegion
  mcpUrl: string
  mcpAppsEnabled?: boolean
  error?: string
}

export type KlingMcpLoginState = 'authorized' | 'pending' | 'failed' | 'unverifiable'

export interface KlingMcpLoginResult {
  success: boolean
  state?: KlingMcpLoginState
  warning?: string
  output: string
  error?: string
}

export interface KlingMcpCommandResult {
  exitCode: number
  stdout: string
  stderr: string
  output: string
}

export const KLING_MCP_PRESETS: Record<KlingMcpRegion, KlingMcpPreset> = {
  global: {
    region: 'global',
    pluginSpec: 'clawhub:kling-ai-global-openclaw',
    mcpName: 'kling-ai',
    mcpUrl: 'https://kling.ai/mcp/plugin',
    guideUrl: 'https://kling.ai/mcp/plugin',
    consoleUrl: 'https://app.klingai.com/global/dev/console'
  },
  cn: {
    region: 'cn',
    pluginSpec: 'clawhub:kling-ai-openclaw',
    mcpName: 'kling-ai',
    mcpUrl: 'https://klingai.com/mcp/plugin',
    guideUrl: 'https://klingai.com/mcp/plugin',
    consoleUrl: 'https://app.klingai.com/cn/dev/console'
  }
}

export const LOGIN_TIMEOUT_MS = 300000
const APPROVAL_POLL_INTERVAL_MS = 2000
const TRUSTED_AUTH_ORIGINS = new Set([
  'https://kling.ai',
  'https://klingai.com',
  'https://app.klingai.com',
  'https://open.klingai.com'
])
const SENSITIVE_OAUTH_PARAMS = new Set([
  'code',
  'state',
  'code_challenge',
  'code_verifier',
  'access_token',
  'refresh_token',
  'client_secret'
])

export const isValidKlingMcpRegion = (region: unknown): region is KlingMcpRegion =>
  region === 'global' || region === 'cn'

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-9;?]*[ -/]*[@-~])/g

export const stripAnsi = (value: string): string => value.replace(ANSI_ESCAPE_RE, '')

export const safeOrigin = (urlLike?: string | null): string | null => {
  if (!urlLike) return null
  try {
    return new URL(urlLike).origin
  } catch {
    return null
  }
}

export const isTrustedAuthUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:' && TRUSTED_AUTH_ORIGINS.has(parsed.origin)
  } catch {
    return false
  }
}

export const maskOAuthUrl = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl)
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_OAUTH_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, '***')
      }
    }
    return parsed.toString()
  } catch {
    return rawUrl
  }
}

const sendLog = (win: BrowserWindow | null, message: string): void => {
  if (!win || win.isDestroyed()) return
  const cleaned = stripAnsi(message)
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
  for (const line of lines) {
    win.webContents.send('install:progress', line)
  }
}

const quoteShellArg = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

export const extractAuthUrl = (line: string, expectUrlNext: boolean): string | null => {
  const cleanLine = stripAnsi(line)
  const match = cleanLine.match(/https?:\/\/[^\s"'<>]+/)
  if (!match) return null
  const url = match[0]
  if (expectUrlNext || /\/authorize\b|oauth|client_id=|response_type=/i.test(url)) {
    return url
  }
  return null
}

export const createAuthUrlDetector = (
  win: BrowserWindow | null,
  enabled: boolean,
  openUrl: (url: string) => Promise<void> = (u) => shell.openExternal(u)
): ((line: string) => void) => {
  let expectUrlNext = false
  let opened = false

  return (rawLine: string): void => {
    if (!enabled || opened) return
    const cleanLine = stripAnsi(rawLine).trim()
    if (!cleanLine) return
    const url = extractAuthUrl(cleanLine, expectUrlNext)
    if (url) {
      expectUrlNext = false
      if (!isTrustedAuthUrl(url)) {
        sendLog(
          win,
          `[Kling AI] Refused untrusted authorization URL origin: ${safeOrigin(url) || 'invalid'}`
        )
        return
      }
      opened = true
      sendLog(win, `[Kling AI] Opening browser to authorize: ${maskOAuthUrl(url)}`)
      void openUrl(url).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        sendLog(win, `[Kling AI] Could not open browser automatically: ${msg}`)
      })
      return
    }
    if (/open this url to authorize/i.test(cleanLine)) {
      expectUrlNext = true
    }
  }
}

export const parseTrailingJson = <T>(rawOutput: string): T | null => {
  const cleaned = stripAnsi(rawOutput).trim()
  let idx = cleaned.indexOf('{')
  while (idx !== -1) {
    try {
      return JSON.parse(cleaned.slice(idx)) as T
    } catch {
      idx = cleaned.indexOf('{', idx + 1)
    }
  }
  return null
}

export interface LineStreamAccumulator {
  push: (chunk: string, onLine: (line: string) => void) => void
  flush: (onLine: (line: string) => void) => void
}

export const createLineAccumulator = (): LineStreamAccumulator => {
  let buffer = ''
  return {
    push: (chunk: string, onLine: (line: string) => void): void => {
      buffer += chunk.replace(/\0/g, '')
      const parts = buffer.split(/\r?\n/)
      buffer = parts.pop() ?? ''
      for (const line of parts) {
        if (line.length > 0) onLine(line)
      }
    },
    flush: (onLine: (line: string) => void): void => {
      if (buffer.length > 0) {
        const line = buffer
        buffer = ''
        onLine(line)
      }
    }
  }
}

const runNativeCmd = (
  win: BrowserWindow | null,
  bin: string,
  args: string[],
  timeoutMs = 120000,
  onStdoutLine?: (line: string) => void
): Promise<KlingMcpCommandResult> => {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      env: getPathEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const stdoutLines: string[] = []
    const stderrLines: string[] = []
    const stdoutAcc = createLineAccumulator()
    const stderrAcc = createLineAccumulator()
    let settled = false

    const buildResult = (exitCode: number, extraStderr?: string): KlingMcpCommandResult => {
      if (extraStderr) stderrLines.push(extraStderr)
      const stdout = stdoutLines.join('\n')
      const stderr = stderrLines.join('\n')
      const output = [stdout, stderr].filter(Boolean).join('\n')
      return { exitCode, stdout, stderr, output }
    }

    const handleStdoutLine = (line: string): void => {
      stdoutLines.push(line)
      sendLog(win, line)
      onStdoutLine?.(line)
    }

    const handleStderrLine = (line: string): void => {
      stderrLines.push(line)
      sendLog(win, line)
    }

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      stdoutAcc.flush(handleStdoutLine)
      stderrAcc.flush(handleStderrLine)
      child.kill('SIGTERM')
      resolve(buildResult(124, 'Command timed out'))
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutAcc.push(chunk.toString('utf8'), handleStdoutLine)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrAcc.push(chunk.toString('utf8'), handleStderrLine)
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const msg = err.message || String(err)
      sendLog(win, msg)
      resolve(buildResult(1, msg))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stdoutAcc.flush(handleStdoutLine)
      stderrAcc.flush(handleStderrLine)
      resolve(buildResult(code ?? 1))
    })
  })
}

const runOpenClaw = async (
  win: BrowserWindow | null,
  args: string[],
  timeoutMs = 120000,
  options?: { openAuthUrl?: boolean; silent?: boolean }
): Promise<KlingMcpCommandResult> => {
  const detectAuthUrl = createAuthUrlDetector(win, Boolean(options?.openAuthUrl))

  if (process.platform === 'win32') {
    const quotedArgs = args.map(quoteShellArg).join(' ')
    const stdoutLines: string[] = []
    const stderrLines: string[] = []
    try {
      await runInWslStreaming(
        `openclaw ${quotedArgs}`,
        (line) => {
          stdoutLines.push(line)
          if (!options?.silent) sendLog(win, line)
          detectAuthUrl(line)
        },
        timeoutMs,
        (errLine) => {
          stderrLines.push(errLine)
          if (!options?.silent) sendLog(win, errLine)
        }
      )
      const stdout = stdoutLines.join('\n')
      const stderr = stderrLines.join('\n')
      return { exitCode: 0, stdout, stderr, output: [stdout, stderr].filter(Boolean).join('\n') }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg && !stderrLines.includes(msg)) stderrLines.push(msg)
      if (!options?.silent && msg) sendLog(win, msg)
      const stdout = stdoutLines.join('\n')
      const stderr = stderrLines.join('\n')
      return { exitCode: 1, stdout, stderr, output: [stdout, stderr].filter(Boolean).join('\n') }
    }
  }

  const bin = findBin('openclaw')
  if (!bin) {
    const msg = 'openclaw CLI not found in PATH'
    return { exitCode: 1, stdout: '', stderr: msg, output: msg }
  }
  return runNativeCmd(options?.silent ? null : win, bin, args, timeoutMs, detectAuthUrl)
}

const readOpenClawConfig = async (): Promise<Record<string, unknown> | null> => {
  try {
    const raw =
      process.platform === 'win32'
        ? await readWslFile('/root/.openclaw/openclaw.json')
        : readFileSync(join(homedir(), '.openclaw', 'openclaw.json'), 'utf8')
    if (!raw) return null
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    return null
  }
}

export const getKlingMcpStatus = async (): Promise<KlingMcpStatus> => {
  const config = await readOpenClawConfig()
  if (!config) {
    return { installed: false }
  }

  const mcp = config.mcp as Record<string, unknown> | undefined
  const servers = mcp?.servers as Record<string, Record<string, unknown>> | undefined
  const apps = mcp?.apps as Record<string, unknown> | undefined

  const klingServer = servers?.['kling-ai']
  const serverUrl = typeof klingServer?.url === 'string' ? klingServer.url.trim() : undefined
  const serverEnabled = Boolean(klingServer) && klingServer?.enabled !== false

  let region: KlingMcpRegion | undefined
  if (serverUrl === KLING_MCP_PRESETS.cn.mcpUrl) {
    region = 'cn'
  } else if (serverUrl === KLING_MCP_PRESETS.global.mcpUrl) {
    region = 'global'
  }

  const installed = Boolean(klingServer && serverEnabled && region)
  return {
    installed,
    region,
    mcpUrl: serverUrl,
    mcpAppsEnabled: apps?.enabled === true
  }
}

export const setupKlingMcp = async (
  win: BrowserWindow | null,
  region: KlingMcpRegion
): Promise<KlingMcpSetupResult> => {
  if (!isValidKlingMcpRegion(region)) {
    return {
      success: false,
      region: 'global',
      mcpUrl: '',
      error: `Unsupported region: ${String(region)}`
    }
  }
  const preset = KLING_MCP_PRESETS[region]

  sendLog(win, `[Kling AI] Installing OpenClaw plugin (${preset.pluginSpec})...`)
  const pluginRes = await runOpenClaw(win, ['plugins', 'install', preset.pluginSpec], 120000)
  if (pluginRes.exitCode !== 0) {
    return {
      success: false,
      region,
      mcpUrl: preset.mcpUrl,
      error:
        pluginRes.output ||
        `Failed to install Kling AI OpenClaw plugin (${preset.pluginSpec}, exit code ${pluginRes.exitCode})`
    }
  }

  const existingConfig = await readOpenClawConfig()
  const existingServers = (existingConfig?.mcp as Record<string, unknown> | undefined)?.servers as
    | Record<string, unknown>
    | undefined
  const serverAlreadyExists = Boolean(existingServers?.[preset.mcpName])

  sendLog(win, `[Kling AI] Configuring Remote MCP (${preset.mcpUrl})...`)
  const mcpConfigRes = serverAlreadyExists
    ? await runOpenClaw(
        win,
        [
          'mcp',
          'set',
          preset.mcpName,
          JSON.stringify({
            url: preset.mcpUrl,
            transport: 'streamable-http',
            auth: 'oauth',
            enabled: true,
            headers: { 'X-Kling-Integration': 'Plugin-OpenClaw' },
            connectionTimeoutMs: 30000,
            timeoutMs: 60000
          })
        ],
        60000
      )
    : await runOpenClaw(
        win,
        [
          'mcp',
          'add',
          preset.mcpName,
          '--url',
          preset.mcpUrl,
          '--transport',
          'streamable-http',
          '--auth',
          'oauth',
          '--header',
          'X-Kling-Integration=Plugin-OpenClaw',
          '--connect-timeout',
          '30',
          '--timeout',
          '60',
          '--no-probe'
        ],
        60000
      )

  if (mcpConfigRes.exitCode !== 0) {
    return {
      success: false,
      region,
      mcpUrl: preset.mcpUrl,
      error: mcpConfigRes.output || 'Failed to configure Kling AI Remote MCP server'
    }
  }

  const warnings: string[] = []
  const enableRes = await runOpenClaw(
    win,
    ['mcp', 'configure', preset.mcpName, '--enable'],
    30000,
    { silent: true }
  )
  if (enableRes.exitCode !== 0) {
    const msg = enableRes.output || 'Could not confirm server enabled state via mcp configure'
    warnings.push(`MCP enable check failed: ${msg}`)
    sendLog(win, `[Kling AI] Warning: ${msg}`)
  }

  sendLog(win, '[Kling AI] Enabling OpenClaw MCP Apps interactive UI...')
  const appsRes = await runOpenClaw(
    win,
    ['config', 'set', 'mcp.apps.enabled', 'true', '--strict-json'],
    30000
  )
  if (appsRes.exitCode !== 0) {
    const msg = appsRes.output || 'Could not enable mcp.apps.enabled'
    warnings.push(`MCP Apps UI enablement failed: ${msg}`)
    sendLog(win, `[Kling AI] Warning: ${msg}`)
  }

  sendLog(win, '[Kling AI] Restarting OpenClaw Gateway...')
  const gwRes = await restartGateway()
  if (gwRes.status !== 'started') {
    const msg = gwRes.error || `gateway status: ${gwRes.status}`
    warnings.push(`Gateway restart failed: ${msg}`)
    sendLog(win, `[Kling AI] Warning: Gateway restart failed: ${msg}`)
  }

  const verified = await getKlingMcpStatus()
  if (!verified.installed || verified.region !== region || verified.mcpUrl !== preset.mcpUrl) {
    return {
      success: false,
      region,
      mcpUrl: preset.mcpUrl,
      mcpAppsEnabled: verified.mcpAppsEnabled,
      error: 'Kling AI MCP configuration could not be verified in openclaw.json'
    }
  }

  if (verified.mcpAppsEnabled !== true && !warnings.some((w) => w.includes('MCP Apps'))) {
    warnings.push('OpenClaw MCP Apps interactive UI is not enabled (mcp.apps.enabled !== true)')
  }

  if (warnings.length > 0) {
    sendLog(
      win,
      `[Kling AI] MCP server configured (${preset.mcpUrl}) with warnings: ${warnings.join('; ')}`
    )
    return {
      success: true,
      partialSuccess: true,
      warnings,
      region,
      mcpUrl: preset.mcpUrl,
      mcpAppsEnabled: verified.mcpAppsEnabled
    }
  }

  sendLog(win, `[Kling AI] Configured (${preset.mcpUrl}). Next: authorize with OAuth login.`)
  return {
    success: true,
    partialSuccess: false,
    region,
    mcpUrl: preset.mcpUrl,
    mcpAppsEnabled: verified.mcpAppsEnabled
  }
}

export interface McpStatusServer {
  name?: string
  configured?: boolean
  enabled?: boolean
  ok?: boolean
  launch?: string
  authStatus?: {
    state?: string
    requiresAuthorization?: boolean
  }
}

export interface McpStatusJson {
  servers?: McpStatusServer[]
}

export interface McpDoctorJson {
  ok?: boolean
  servers?: Array<{
    name?: string
    ok?: boolean
    issues?: Array<{
      level?: string
      message?: string
    }>
  }>
}

export const isLaunchMatchingEndpoint = (
  launch: string | undefined,
  configuredUrl: string
): boolean => {
  const launchOrigin = safeOrigin(launch)
  const targetOrigin = safeOrigin(configuredUrl)
  if (!launchOrigin || !targetOrigin || launchOrigin !== targetOrigin) return false
  // When launch includes a non-root path, require exact path match too.
  try {
    const parsedLaunch = new URL(launch as string)
    const parsedTarget = new URL(configuredUrl)
    if (parsedLaunch.pathname && parsedLaunch.pathname !== '/') {
      return parsedLaunch.pathname.replace(/\/+$/, '') === parsedTarget.pathname.replace(/\/+$/, '')
    }
  } catch {
    return false
  }
  return true
}

export const evaluateMcpServerStatus = (
  statusServer: McpStatusServer | undefined,
  configuredUrl: string
): { state: KlingMcpLoginState; reason?: string } => {
  if (!statusServer || !statusServer.enabled) {
    return {
      state: 'failed',
      reason: `Kling AI MCP server is disabled or missing (enabled=${String(statusServer?.enabled)})`
    }
  }
  if (!isLaunchMatchingEndpoint(statusServer.launch, configuredUrl)) {
    return {
      state: 'failed',
      reason: `Kling AI MCP launch origin mismatch (launch=${statusServer.launch || 'unknown'}, expected=${configuredUrl})`
    }
  }
  const authState = (statusServer.authStatus?.state || '').toLowerCase()
  if (authState === 'authorized') {
    if (statusServer.ok === false) {
      return {
        state: 'failed',
        reason: 'Kling AI MCP server reported ok=false after authorization'
      }
    }
    return { state: 'authorized' }
  }
  if (
    authState === 'pending' ||
    authState === 'requires_authorization' ||
    authState === 'unauthorized' ||
    statusServer.authStatus?.requiresAuthorization === true
  ) {
    return {
      state: 'pending',
      reason: `Waiting for browser OAuth approval (state=${statusServer.authStatus?.state || 'pending'})`
    }
  }
  return {
    state: 'failed',
    reason: `OAuth authorization did not succeed (state=${statusServer.authStatus?.state || 'unknown'})`
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const loginKlingMcp = async (
  win: BrowserWindow | null,
  expectedRegion?: KlingMcpRegion,
  options?: { authCode?: string; maxWaitMs?: number; pollIntervalMs?: number }
): Promise<KlingMcpLoginResult> => {
  if (expectedRegion !== undefined && !isValidKlingMcpRegion(expectedRegion)) {
    return {
      success: false,
      state: 'failed',
      output: '',
      error: `Unsupported region: ${String(expectedRegion)}`
    }
  }

  const current = await getKlingMcpStatus()
  const targetPreset = expectedRegion ? KLING_MCP_PRESETS[expectedRegion] : undefined

  if (!current.installed || !current.mcpUrl) {
    return {
      success: false,
      state: 'failed',
      output: '',
      error: 'Kling AI Remote MCP is not configured or is disabled. Configure it first.'
    }
  }

  if (
    targetPreset &&
    (current.region !== expectedRegion || current.mcpUrl !== targetPreset.mcpUrl)
  ) {
    return {
      success: false,
      state: 'failed',
      output: '',
      error: `Selected region (${expectedRegion}) does not match configured server (${current.mcpUrl}). Reconfigure MCP first.`
    }
  }

  const loginArgs = ['mcp', 'login', 'kling-ai']
  if (options?.authCode?.trim()) {
    loginArgs.push('--code', options.authCode.trim())
  }

  sendLog(win, `[Kling AI] Starting OAuth login for ${current.mcpUrl}...`)
  const loginRes = await runOpenClaw(win, loginArgs, LOGIN_TIMEOUT_MS, {
    openAuthUrl: true
  })
  if (loginRes.exitCode !== 0) {
    return {
      success: false,
      state: 'failed',
      output: loginRes.output,
      error: loginRes.output || 'OAuth login did not complete'
    }
  }

  sendLog(
    win,
    '[Kling AI] Checking stored OAuth status (`openclaw mcp status --json --verbose`)...'
  )
  const maxWaitMs = options?.maxWaitMs ?? 60000
  const pollIntervalMs = options?.pollIntervalMs ?? APPROVAL_POLL_INTERVAL_MS
  const deadline = Date.now() + maxWaitMs
  let lastStatusOutput = ''
  let lastEval: { state: KlingMcpLoginState; reason?: string } = { state: 'failed' }

  for (;;) {
    const statusRes = await runOpenClaw(win, ['mcp', 'status', '--json', '--verbose'], 30000, {
      silent: true
    })
    lastStatusOutput = statusRes.output
    const statusJson = parseTrailingJson<McpStatusJson>(statusRes.stdout || statusRes.output)
    const statusServer = statusJson?.servers?.find((s) => s.name === 'kling-ai')
    if (statusRes.exitCode !== 0 || !statusServer) {
      return {
        success: false,
        state: 'failed',
        output: [loginRes.output, statusRes.output].filter(Boolean).join('\n'),
        error: 'Could not verify Kling AI OAuth status from OpenClaw'
      }
    }

    lastEval = evaluateMcpServerStatus(statusServer, current.mcpUrl)
    if (lastEval.state === 'authorized' || lastEval.state === 'failed') {
      break
    }
    if (Date.now() >= deadline) {
      break
    }
    await sleep(pollIntervalMs)
  }

  if (lastEval.state !== 'authorized') {
    const manualHint = /--code\s+<code>/i.test(loginRes.output)
      ? ' Complete browser approval or retry with --code if callback was blocked.'
      : ''
    return {
      success: false,
      state: lastEval.state,
      output: [loginRes.output, lastStatusOutput].filter(Boolean).join('\n'),
      error: `${lastEval.reason || 'OAuth authorization is incomplete.'}${manualHint}`
    }
  }

  sendLog(
    win,
    '[Kling AI] Probing live MCP connectivity (`openclaw mcp doctor kling-ai --json --probe`)...'
  )
  const doctorRes = await runOpenClaw(
    win,
    ['mcp', 'doctor', 'kling-ai', '--json', '--probe'],
    45000
  )
  const combinedOutput = [loginRes.output, doctorRes.output].filter(Boolean).join('\n')
  const doctorJson = parseTrailingJson<McpDoctorJson>(doctorRes.stdout || doctorRes.output)
  const doctorServer = doctorJson?.servers?.find((s) => s.name === 'kling-ai')
  const blockingIssues =
    doctorServer?.issues?.filter((i) => i.level === 'error' || i.level === 'warning') ?? []
  const gatewayOwnedProbeError =
    /gateway/i.test(doctorRes.output) && /--probe|probe/i.test(doctorRes.output)

  if (gatewayOwnedProbeError) {
    const passiveDoctorRes = await runOpenClaw(
      win,
      ['mcp', 'doctor', 'kling-ai', '--json'],
      30000,
      {
        silent: true
      }
    )
    const passiveJson = parseTrailingJson<McpDoctorJson>(
      passiveDoctorRes.stdout || passiveDoctorRes.output
    )
    const passiveServer = passiveJson?.servers?.find((s) => s.name === 'kling-ai')
    if (passiveDoctorRes.exitCode === 0 && passiveJson?.ok && passiveServer?.ok) {
      const warning =
        'Live --probe skipped because OpenClaw Gateway owns OAuth tokens; configuration and authorized state verified.'
      sendLog(win, `[Kling AI] ${warning}`)
      return {
        success: true,
        state: 'unverifiable',
        warning,
        output: [combinedOutput, passiveDoctorRes.output].filter(Boolean).join('\n')
      }
    }
  }

  if (
    doctorRes.exitCode !== 0 ||
    doctorJson?.ok !== true ||
    !doctorServer ||
    !doctorServer.ok ||
    blockingIssues.length > 0
  ) {
    const issueSummary = blockingIssues
      .map((i) => i.message)
      .filter(Boolean)
      .join('; ')
    return {
      success: false,
      state: 'failed',
      output: combinedOutput,
      error: issueSummary || doctorRes.output || 'MCP doctor connectivity check failed'
    }
  }

  sendLog(win, `[Kling AI] OAuth authorized and live connectivity verified (${current.mcpUrl})!`)
  return {
    success: true,
    state: 'authorized',
    output: combinedOutput
  }
}
