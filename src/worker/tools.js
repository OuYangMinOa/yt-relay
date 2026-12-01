// @ts-check
// worker 需要的執行檔：yt-dlp（第一次啟動時從 GitHub 下載官方的單一執行檔，之後自己更新）、
// ffmpeg（npm 的 ffmpeg-static，沒有的話找 PATH；都沒有就只接音訊和清單的工作）。
// yt-dlp 解 YouTube 的簽章要 JavaScript 執行環境，直接用跑 worker 的這個 Node.js。

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

import { JobError } from '../errors.js'

const RELEASES = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'

/** 這台電腦要下載哪一個 yt-dlp 執行檔 */
export function ytdlpAsset(platform = process.platform, arch = process.arch) {
  /** @type {Record<string, Record<string, string>>} */
  const assets = {
    win32: { x64: 'yt-dlp.exe', ia32: 'yt-dlp_x86.exe', arm64: 'yt-dlp_arm64.exe' },
    darwin: { x64: 'yt-dlp_macos', arm64: 'yt-dlp_macos' },
    linux: { x64: 'yt-dlp_linux', arm64: 'yt-dlp_linux_aarch64', arm: 'yt-dlp_linux_armv7l' },
  }
  const asset = assets[platform]?.[arch]
  if (!asset) throw new Error(`yt-dlp 沒有 ${platform}/${arch} 的執行檔`)
  return asset
}

/**
 * 跑一個指令，收集輸出。signal 中止時連子行程一起砍掉。
 * @param {string[]} command 執行檔和固定的參數
 * @param {string[]} args
 * @param {{ signal?: AbortSignal, onLine?: (line: string) => void }} [options]
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
export function run(command, args, { signal, onLine } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new JobError('cancelled'))
    const child = spawn(command[0], [...command.slice(1), ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // 非 Windows 開新的 process group，砍的時候連 ffmpeg 一起砍
      detached: process.platform !== 'win32',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    })
    let stdout = ''
    let stderr = ''
    /** @param {import('node:stream').Readable} stream @param {(chunk: string) => void} keep */
    const read = (stream, keep) => {
      let partial = ''
      stream.setEncoding('utf8')
      stream.on('data', (/** @type {string} */ chunk) => {
        keep(chunk)
        if (!onLine) return
        const lines = (partial + chunk).split(/\r?\n|\r/)
        partial = lines.pop() ?? ''
        for (const line of lines) if (line) onLine(line)
      })
    }
    read(/** @type {import('node:stream').Readable} */ (child.stdout), (chunk) => (stdout += chunk))
    // stderr 只留最後 64 KB，判斷錯誤原因夠用了
    read(/** @type {import('node:stream').Readable} */ (child.stderr), (chunk) => (stderr = (stderr + chunk).slice(-65536)))
    const abort = () => killTree(child)
    signal?.addEventListener('abort', abort, { once: true })
    child.on('error', (err) => {
      signal?.removeEventListener('abort', abort)
      reject(err)
    })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) reject(new JobError('cancelled'))
      else resolve({ code, stdout, stderr })
    })
  })
}

/** @param {import('node:child_process').ChildProcess} child */
function killTree(child) {
  if (child.exitCode !== null || !child.pid) return
  if (process.platform === 'win32') {
    // yt-dlp.exe 是 PyInstaller 打包的，真正在跑的是它的子行程，還有 ffmpeg
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }
}

/** @param {string} url */
async function download(url) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`下載 ${url} 失敗：HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

/**
 * yt-dlp 不在就從 GitHub 下載，比對官方的 SHA2-256SUMS
 * @param {string} binDir @param {(message: string) => void} log
 * @returns {Promise<string>} 執行檔的路徑
 */
export async function ensureYtdlp(binDir, log) {
  const file = path.join(binDir, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
  if (fs.existsSync(file)) return file
  const asset = ytdlpAsset()
  log(`下載 yt-dlp（${asset}）…`)
  await fsp.mkdir(binDir, { recursive: true })
  const [binary, sums] = await Promise.all([download(`${RELEASES}/${asset}`), download(`${RELEASES}/SHA2-256SUMS`)])
  const expected = sums
    .toString('utf8')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name === asset)?.[0]
  const actual = createHash('sha256').update(binary).digest('hex')
  if (!expected || expected.toLowerCase() !== actual) throw new Error('yt-dlp 的 SHA-256 對不上，沒有安裝')
  const temp = `${file}.download`
  await fsp.writeFile(temp, binary, { mode: 0o755 })
  await fsp.rename(temp, file)
  return file
}

/** @param {string[]} ytdlp */
export async function ytdlpVersion(ytdlp) {
  const { code, stdout } = await run(ytdlp, ['--version'])
  return code === 0 ? stdout.trim() : ''
}

/**
 * yt-dlp 的自動更新：YouTube 改版時舊版很快就會壞
 * @param {string[]} ytdlp @param {(message: string) => void} log
 */
export async function updateYtdlp(ytdlp, log) {
  const { code, stdout, stderr } = await run(ytdlp, ['-U'])
  const output = `${stdout}\n${stderr}`
  const line = output.split(/\r?\n/).find((l) => /Updated yt-dlp to|yt-dlp is up to date|ERROR/i.test(l))
  log(`yt-dlp -U: ${line?.trim() || (code === 0 ? '完成' : `exit ${code}`)}`)
}

/** ffmpeg-static 附的，沒有就找 PATH 上的 @returns {Promise<string | null>} */
export async function findFfmpeg() {
  if (process.env.YT_RELAY_FFMPEG) return process.env.YT_RELAY_FFMPEG
  try {
    const mod = await import('ffmpeg-static')
    const file = /** @type {string | null} */ (mod.default)
    if (file && fs.existsSync(file)) return file
  } catch {
    // 沒裝（例如 npm install --omit=optional）
  }
  try {
    const { code } = await run(['ffmpeg'], ['-version'])
    if (code === 0) return 'ffmpeg'
  } catch {
    // PATH 上也沒有
  }
  return null
}
