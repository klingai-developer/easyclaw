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

export interface KlingMcpLoginResult {
  success: boolean
  output: string
  error?: string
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

const sendLog = (win: BrowserWindow | null, message: string): void => {
  if (!win || win.isDestroyed()) return
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
  for (const line of lines) {
    win.webContents.send('install:progress', line)
  }
}

const quoteShellArg = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

const extractAuthUrl = (line: string, expectUrlNext: boolean): string | null => {
  const match = line.match(/https?:\/\/[^\s"'<>]+/)
  if (!match) return null
  const url = match[0]
  if (expectUrlNext || /\/authorize\b|oauth|client_id=|response_type=/i.test(url)) {
    return url
  }
  return null
}

const createAuthUrlDetector = (
  win: BrowserWindow | null,
  enabled: boolean
): ((chunk: string) => void) => {
  let expectUrlNext = false
  let opened = false

  return (chunk: string): void => {
    if (!enabled || opened) return
    const lines = chunk.split(/\r?\n/)
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      const url = extractAuthUrl(line, expectUrlNext)
      if (url) {
        opened = true
        expectUrlNext = false
        sendLog(win, `[Kling AI] Opening browser to authorize: ${url}`)
        void shell.openExternal(url).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err)
          sendLog(win, `[Kling AI] Could not open browser automatically: ${msg}`)
        })
        return
      }
      if (/open this url to authorize/i.test(line)) {
        expectUrlNext = true
      }
    }
  }
}

const parseTrailingJson = <T>(output: string): T | null => {
  const trimmed = output.trim()
  const idx = trimmed.indexOf('{')
  if (idx === -1) return null
  try {
    return JSON.parse(trimmed.slice(idx)) as T
  } catch {
    return null
  }
}

const runNativeCmd = (
  win: BrowserWindow | null,
  bin: string,
  args: string[],
  timeoutMs = 120000,
  onChunkText?: (text: string) => void
): Promise<{ exitCode: number; output: string }> => {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      env: getPathEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let output = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      resolve({ exitCode: 124, output: `${output}\nCommand timed out` })
    }, timeoutMs)

    const onChunk = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      output += text
      sendLog(win, text)
      onChunkText?.(text)
    }

    child.stdout?.on('data', onChunk)
    child.stderr?.on('data', onChunk)

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const msg = err.message || String(err)
      sendLog(win, msg)
      resolve({ exitCode: 1, output: msg })
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ exitCode: code ?? 1, output })
    })
  })
}

const runOpenClaw = async (
  win: BrowserWindow | null,
  args: string[],
  timeoutMs = 120000,
  options?: { openAuthUrl?: boolean; silent?: boolean }
): Promise<{ exitCode: number; output: string }> => {
  const detectAuthUrl = createAuthUrlDetector(win, Boolean(options?.openAuthUrl))

  if (process.platform === 'win32') {
    const quotedArgs = args.map(quoteShellArg).join(' ')
    const lines: string[] = []
    try {
      await runInWslStreaming(
        `openclaw ${quotedArgs}`,
        (line) => {
          lines.push(line)
          if (!options?.silent) {
            sendLog(win, line)
          }
          detectAuthUrl(line)
        },
        timeoutMs
      )
      return { exitCode: 0, output: lines.join('\n') }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const combined = lines.length > 0 ? lines.join('\n') : msg
      if (!options?.silent && msg && !lines.includes(msg)) {
        sendLog(win, msg)
      }
      return { exitCode: 1, output: combined }
    }
  }

  const bin = findBin('openclaw')
  if (!bin) {
    return {
      exitCode: 1,
      output: 'openclaw CLI not found in PATH'
    }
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
  const preset = KLING_MCP_PRESETS[region]
  if (!preset) {
    return {
      success: false,
      region,
      mcpUrl: '',
      error: `Unsupported region: ${region}`
    }
  }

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

  sendLog(win, `[Kling AI] Configuring Remote MCP (${preset.mcpUrl})...`)
  const mcpAddRes = await runOpenClaw(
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

  if (mcpAddRes.exitCode !== 0) {
    return {
      success: false,
      region,
      mcpUrl: preset.mcpUrl,
      error: mcpAddRes.output || 'Failed to configure Kling AI Remote MCP server'
    }
  }

  // Ensure server is enabled even if previously disabled in openclaw.json
  await runOpenClaw(win, ['mcp', 'configure', preset.mcpName, '--enable'], 30000, { silent: true })

  const warnings: string[] = []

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

interface McpStatusJson {
  servers?: Array<{
    name?: string
    configured?: boolean
    enabled?: boolean
    ok?: boolean
    launch?: string
    authStatus?: {
      state?: string
      requiresAuthorization?: boolean
    }
  }>
}

interface McpDoctorJson {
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

export const loginKlingMcp = async (
  win: BrowserWindow | null,
  expectedRegion?: KlingMcpRegion
): Promise<KlingMcpLoginResult> => {
  const current = await getKlingMcpStatus()
  const targetPreset = expectedRegion ? KLING_MCP_PRESETS[expectedRegion] : undefined

  if (!current.installed || !current.mcpUrl) {
    return {
      success: false,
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
      output: '',
      error: `Selected region (${expectedRegion}) does not match configured server (${current.mcpUrl}). Reconfigure MCP first.`
    }
  }

  sendLog(win, `[Kling AI] Starting OAuth login for ${current.mcpUrl}...`)
  const loginRes = await runOpenClaw(win, ['mcp', 'login', 'kling-ai'], 120000, {
    openAuthUrl: true
  })
  if (loginRes.exitCode !== 0) {
    return {
      success: false,
      output: loginRes.output,
      error: loginRes.output || 'OAuth login did not complete'
    }
  }

  sendLog(
    win,
    '[Kling AI] Checking stored OAuth status (`openclaw mcp status --json --verbose`)...'
  )
  const statusRes = await runOpenClaw(win, ['mcp', 'status', '--json', '--verbose'], 30000, {
    silent: true
  })
  const statusJson = parseTrailingJson<McpStatusJson>(statusRes.output)
  const statusServer = statusJson?.servers?.find((s) => s.name === 'kling-ai')

  if (statusRes.exitCode !== 0 || !statusServer) {
    return {
      success: false,
      output: [loginRes.output, statusRes.output].filter(Boolean).join('\n'),
      error: 'Could not verify Kling AI OAuth status from OpenClaw'
    }
  }

  if (!statusServer.enabled || !statusServer.ok || statusServer.launch !== current.mcpUrl) {
    return {
      success: false,
      output: [loginRes.output, statusRes.output].filter(Boolean).join('\n'),
      error: `Kling AI MCP server state mismatch (enabled=${String(statusServer.enabled)}, launch=${statusServer.launch || 'unknown'})`
    }
  }

  if (statusServer.authStatus?.state !== 'authorized') {
    const manualHint = /--code\s+<code>/i.test(loginRes.output)
      ? ' Browser callback did not complete automatically.'
      : ''
    return {
      success: false,
      output: [loginRes.output, statusRes.output].filter(Boolean).join('\n'),
      error: `OAuth authorization is not complete (state=${statusServer.authStatus?.state || 'unknown'}).${manualHint}`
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
  const doctorJson = parseTrailingJson<McpDoctorJson>(doctorRes.output)
  const doctorServer = doctorJson?.servers?.find((s) => s.name === 'kling-ai')
  const blockingIssues =
    doctorServer?.issues?.filter((i) => i.level === 'error' || i.level === 'warning') ?? []

  if (doctorRes.exitCode !== 0 || !doctorServer || !doctorServer.ok || blockingIssues.length > 0) {
    const issueSummary = blockingIssues
      .map((i) => i.message)
      .filter(Boolean)
      .join('; ')
    return {
      success: false,
      output: combinedOutput,
      error: issueSummary || doctorRes.output || 'MCP doctor connectivity check failed'
    }
  }

  sendLog(win, `[Kling AI] OAuth authorized and live connectivity verified (${current.mcpUrl})!`)
  return {
    success: true,
    output: combinedOutput
  }
}
