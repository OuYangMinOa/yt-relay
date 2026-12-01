// @ts-check
// worker 的資料夾與設定檔。設定的優先順序：指令參數 > 環境變數 > 設定檔。

import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'

export const DEFAULT_HUB = 'https://ouyang.app/yt-relay'

/** yt-dlp、暫存檔、設定檔和 log 都放這裡 */
export function home() {
  if (process.env.YT_RELAY_HOME) return process.env.YT_RELAY_HOME
  if (process.platform === 'win32')
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'yt-relay')
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'yt-relay')
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'yt-relay')
}

export const configPath = () => path.join(home(), 'config.json')
export const logPath = () => path.join(home(), 'worker.log')

/**
 * @typedef {{ hub: string, token: string, name: string, slots: number, cookies: string }} Config
 */

/** @returns {Promise<Partial<Config>>} */
export async function loadFile() {
  try {
    return JSON.parse(await fsp.readFile(configPath(), 'utf8'))
  } catch {
    return {}
  }
}

/** @param {Partial<Config>} config */
export async function saveFile(config) {
  await fsp.mkdir(home(), { recursive: true })
  await fsp.writeFile(configPath(), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
}

/**
 * @param {Record<string, string | boolean | undefined>} flags
 * @returns {Promise<Config>}
 */
export async function resolveConfig(flags) {
  const file = await loadFile()
  const env = process.env
  const pick = (/** @type {string} */ key, /** @type {string} */ envKey) => {
    const flag = flags[key]
    if (typeof flag === 'string' && flag) return flag
    if (env[envKey]) return env[envKey]
    const saved = /** @type {Record<string, unknown>} */ (file)[key]
    return saved === undefined || saved === null ? '' : String(saved)
  }
  const slots = Number(pick('slots', 'YT_RELAY_SLOTS') || 1)
  return {
    hub: (pick('hub', 'YT_RELAY_HUB') || DEFAULT_HUB).replace(/\/+$/, ''),
    token: pick('token', 'YT_RELAY_TOKEN'),
    name: pick('name', 'YT_RELAY_NAME') || os.hostname(),
    slots: Number.isInteger(slots) && slots >= 1 && slots <= 8 ? slots : 1,
    cookies: pick('cookies', 'YT_RELAY_COOKIES'),
  }
}

/** @param {string} token */
export const mask = (token) => (token ? `${token.slice(0, 4)}…${token.slice(-4)}` : '(沒有設定)')
