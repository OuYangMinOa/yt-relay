#!/usr/bin/env node
// @ts-check
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { VERSION } from '../src/version.js'

const HELP = `yt-relay ${VERSION}：YouTube 下載中繼

伺服器上：
  yt-relay hub                      啟動 hub（設定用環境變數，見 README）

下載用的電腦上：
  yt-relay worker setup --token <金鑰> [--hub <網址>] [--name <名稱>] [--slots <同時幾個>] [--cookies <cookies.txt>]
                                    存設定（%LOCALAPPDATA%\\yt-relay\\config.json）
  yt-relay worker install           Windows：登記成登入時自動在背景執行，並馬上啟動
  yt-relay worker uninstall         Windows：停止並移除
  yt-relay worker status            看設定、排程狀態和最近的 log
  yt-relay worker                   在前景執行（Ctrl+C 結束）
`

const MINUTE = 60_000

async function hub() {
  const { Hub, parseTokens, DEFAULTS } = await import('../src/hub/hub.js')
  const env = process.env
  /** @param {string} name @param {number} fallback @param {number} unit */
  const number = (name, fallback, unit) => {
    const value = Number(env[name])
    return env[name] && Number.isFinite(value) && value > 0 ? value * unit : fallback
  }
  const instance = new Hub({
    dataDir: env.DATA_DIR || path.join(os.tmpdir(), 'yt-relay'),
    clientTokens: parseTokens(env.CLIENT_TOKENS, 'client'),
    workerTokens: parseTokens(env.WORKER_TOKENS, 'worker'),
    keepMs: number('KEEP_MINUTES', DEFAULTS.keepMs, MINUTE),
    jobTimeoutMs: number('JOB_TIMEOUT_MINUTES', DEFAULTS.jobTimeoutMs, MINUTE),
    queueTimeoutMs: number('QUEUE_TIMEOUT_MINUTES', DEFAULTS.queueTimeoutMs, MINUTE),
    maxStorageBytes: number('MAX_STORAGE_MB', DEFAULTS.maxStorageBytes, 1024 ** 2),
    maxBytes: number('MAX_FILE_MB', DEFAULTS.maxBytes, 1024 ** 2),
    maxDuration: number('MAX_DURATION_MINUTES', DEFAULTS.maxDuration, 60),
  })
  const port = await instance.listen(Number(env.PORT || 8080), env.HOST || undefined)
  instance.log(`yt-relay hub ${VERSION} listening on :${port}`)
  const shutdown = () => instance.close().finally(() => process.exit(0))
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

/** @param {string[]} args */
async function worker(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      hub: { type: 'string' },
      token: { type: 'string' },
      name: { type: 'string' },
      slots: { type: 'string' },
      cookies: { type: 'string' },
      'log-file': { type: 'boolean' },
    },
  })
  const config = await import('../src/worker/config.js')
  const service = await import('../src/worker/service.js')
  const command = positionals[0] ?? 'run'

  if (command === 'setup') {
    const saved = await config.loadFile()
    /** @type {Record<string, unknown>} */
    const next = { ...saved }
    for (const key of ['hub', 'token', 'name', 'cookies']) {
      const value = /** @type {Record<string, unknown>} */ (values)[key]
      if (typeof value === 'string') next[key] = value
    }
    if (values.slots) next.slots = Number(values.slots)
    if (typeof next.cookies === 'string' && next.cookies) next.cookies = path.resolve(next.cookies)
    await config.saveFile(next)
    const resolved = await config.resolveConfig({})
    console.log(`已存到 ${config.configPath()}`)
    console.log(`  hub    ${resolved.hub}\n  金鑰   ${config.mask(resolved.token)}\n  名稱   ${resolved.name}\n  同時   ${resolved.slots} 個`)
    if (resolved.cookies) console.log(`  cookies ${resolved.cookies}`)
    return
  }
  if (command === 'install') {
    const resolved = await config.resolveConfig({})
    if (!resolved.token) throw new Error('還沒設定金鑰：先跑 yt-relay worker setup --token <金鑰>')
    await service.install()
    console.log(`已登記工作排程「${service.TASK}」並啟動，登入 Windows 時會自動在背景執行`)
    console.log(`log：${config.logPath()}`)
    return
  }
  if (command === 'uninstall') {
    await service.uninstall()
    console.log(`已停止並移除「${service.TASK}」`)
    return
  }
  if (command === 'status') {
    const resolved = await config.resolveConfig({})
    console.log(`設定檔  ${config.configPath()}`)
    console.log(`hub     ${resolved.hub}\n金鑰    ${config.mask(resolved.token)}\n名稱    ${resolved.name}\n同時    ${resolved.slots} 個`)
    const state = await service.taskState()
    if (process.platform === 'win32') console.log(`排程    ${state || '沒有登記（yt-relay worker install）'}`)
    const log = config.logPath()
    if (fs.existsSync(log)) {
      const lines = fs.readFileSync(log, 'utf8').trimEnd().split('\n').slice(-15)
      console.log(`\n最近的 log（${log}）：\n${lines.join('\n')}`)
    }
    return
  }
  if (command !== 'run') throw new Error(`不認得的指令：worker ${command}\n\n${HELP}`)

  const log = service.createLogger(Boolean(values['log-file']))
  const { startWorker } = await import('../src/worker/worker.js')
  const resolved = await config.resolveConfig(values)
  const running = await startWorker(resolved, { log })
  const shutdown = () => running.stop().finally(() => process.exit(0))
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

const [command, ...rest] = process.argv.slice(2)
try {
  if (command === 'hub') await hub()
  else if (command === 'worker') await worker(rest)
  else if (command === '--version' || command === '-v') console.log(VERSION)
  else {
    console.log(HELP)
    if (command && command !== 'help' && command !== '--help' && command !== '-h') process.exitCode = 1
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
}
