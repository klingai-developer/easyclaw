import { spawn } from 'child_process'
import { BrowserWindow } from 'electron'
import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { restartGateway } from './gateway'
import { findBin, getPathEnv } from './path-utils'
import { WSL_NVM_INIT, readWslFile, runInWsl } from './wsl-utils'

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
  region: KlingMcpRegion
  mcpUrl: string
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

const runNativeCmd = (
  win: BrowserWindow | null,
  bin: string,
  args: string[],
  timeoutMs = 120000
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
  timeoutMs = 120000
): Promise<{ exitCode: number; output: string }> => {
  if (process.platform === 'win32') {
    const quotedArgs = args.map(quoteShellArg).join(' ')
    try {
      const output = await runInWsl(`${WSL_NVM_INIT} && openclaw ${quotedArgs}`, timeoutMs)
      if (output) {
        sendLog(win, output)
      }
      return { exitCode: 0, output }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg) {
        sendLog(win, msg)
      }
      return { exitCode: 1, output: msg }
    }
  }

  const bin = findBin('openclaw')
  if (!bin) {
    return {
      exitCode: 1,
      output: 'openclaw CLI not found in PATH'
    }
  }
  return runNativeCmd(win, bin, args, timeoutMs)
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
  const plugins = config.plugins as Record<string, unknown> | undefined
  const pluginEntries = plugins?.entries as Record<string, unknown> | undefined

  const klingServer = servers?.['kling-ai']
  const serverUrl = typeof klingServer?.url === 'string' ? klingServer.url : undefined

  const hasCnPlugin = Boolean(pluginEntries?.['kling-ai-openclaw'])
  const hasGlobalPlugin = Boolean(pluginEntries?.['kling-ai-global-openclaw'])

  let region: KlingMcpRegion | undefined
  if (serverUrl?.includes('klingai.com')) {
    region = 'cn'
  } else if (serverUrl?.includes('kling.ai')) {
    region = 'global'
  } else if (hasCnPlugin && !hasGlobalPlugin) {
    region = 'cn'
  } else if (hasGlobalPlugin) {
    region = 'global'
  }

  const installed = Boolean(serverUrl)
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

  sendLog(win, '[Kling AI] Enabling OpenClaw MCP Apps interactive UI...')
  const appsRes = await runOpenClaw(
    win,
    ['config', 'set', 'mcp.apps.enabled', 'true', '--strict-json'],
    30000
  )
  if (appsRes.exitCode !== 0) {
    sendLog(win, '[Kling AI] Warning: could not enable mcp.apps.enabled automatically.')
  }

  sendLog(win, '[Kling AI] Restarting OpenClaw Gateway...')
  const gwRes = await restartGateway()
  if (gwRes.status !== 'started') {
    sendLog(win, `[Kling AI] Gateway restart warning: ${gwRes.error || 'unknown error'}`)
  }

  sendLog(win, `[Kling AI] Configured (${preset.mcpUrl}). Next: authorize with OAuth login.`)
  return {
    success: true,
    region,
    mcpUrl: preset.mcpUrl
  }
}

export const loginKlingMcp = async (win: BrowserWindow | null): Promise<KlingMcpLoginResult> => {
  sendLog(win, '[Kling AI] Starting OAuth login (`openclaw mcp login kling-ai`)...')
  const loginRes = await runOpenClaw(win, ['mcp', 'login', 'kling-ai'], 120000)
  if (loginRes.exitCode !== 0) {
    return {
      success: false,
      output: loginRes.output,
      error: loginRes.output || 'OAuth login did not complete'
    }
  }

  sendLog(win, '[Kling AI] Verifying MCP health (`openclaw mcp doctor kling-ai`)...')
  const doctorRes = await runOpenClaw(win, ['mcp', 'doctor', 'kling-ai'], 45000)
  const combinedOutput = [loginRes.output, doctorRes.output].filter(Boolean).join('\n')

  if (doctorRes.exitCode !== 0) {
    return {
      success: false,
      output: combinedOutput,
      error: doctorRes.output || 'MCP doctor check reported an issue'
    }
  }

  sendLog(win, '[Kling AI] OAuth connected and verified!')
  return {
    success: true,
    output: combinedOutput
  }
}
