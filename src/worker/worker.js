// @ts-check
// worker：連上 hub 的 WebSocket 等工作，在這台電腦上下載，再把檔案 PUT 回 hub。
// 斷線就自動重連；斷線時手上的工作直接放棄，hub 會改派。

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import WebSocket from 'ws'

import { JobError } from '../errors.js'
import { VERSION } from '../version.js'
import { home } from './config.js'
import { runJob } from './job.js'
import { ensureYtdlp, findFfmpeg, updateYtdlp, ytdlpVersion } from './tools.js'

const HOUR = 3600_000
/** 多久檢查一次 yt-dlp 有沒有新版 */
const UPDATE_EVERY = 12 * HOUR
/** 下載失敗（不是被擋、不是影片的問題）時，距離上次檢查超過這麼久就再檢查一次新版 */
const UPDATE_AFTER_FAILURE = HOUR
/** 上傳時一段多大：家裡上傳 2 Mbps 也能在反向代理的 60 秒內傳完 */
const CHUNK = 8 * 1024 * 1024
/** hub 每 25 秒 ping 一次，這麼久沒收到東西就當作斷線 */
const SILENCE_MS = 70_000

/**
 * @param {import('./config.js').Config} config
 * @param {{ log: (message: string) => void, ytdlp?: string[], ffmpeg?: string | null, updates?: boolean }} options
 *   ytdlp／ffmpeg 給測試換成假的
 */
export async function startWorker(config, { log, ...options }) {
  if (!config.token) throw new Error('沒有 worker 金鑰：先跑 yt-relay worker setup --token <金鑰>')
  const base = new URL(`${config.hub}/`)
  const wsUrl = new URL('worker/ws', base)
  wsUrl.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:'

  const workDir = path.join(home(), 'work')
  await fsp.rm(workDir, { recursive: true, force: true })
  await fsp.mkdir(workDir, { recursive: true })

  const ytdlp = options.ytdlp ?? [await ensureYtdlp(path.join(home(), 'bin'), log)]
  const ffmpeg = options.ffmpeg !== undefined ? options.ffmpeg : await findFfmpeg()
  const updates = options.updates ?? true
  if (!ffmpeg) log('找不到 ffmpeg，只接音訊和清單的工作')
  const kinds = ffmpeg ? ['video', 'audio', 'info'] : ['audio', 'info']
  let version = ''
  let lastUpdate = 0
  let updating = false

  /** @type {Map<string, AbortController>} */
  const running = new Map()
  /** @type {WebSocket | null} */
  let ws = null
  let stopped = false
  let backoff = 1000
  /** @type {NodeJS.Timeout | undefined} */
  let reconnectTimer
  /** @type {NodeJS.Timeout | undefined} */
  let silenceTimer

  const send = (/** @type {object} */ message) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
  }
  const hello = () => send({ type: 'hello', name: config.name, version: VERSION, ytdlp: version, kinds, slots: config.slots })

  async function update(force = false) {
    if (!updates || updating || running.size > 0) return
    if (!force && Date.now() - lastUpdate < UPDATE_EVERY) return
    updating = true
    lastUpdate = Date.now()
    try {
      await updateYtdlp(ytdlp, log)
    } catch (err) {
      log(`yt-dlp 更新失敗：${err instanceof Error ? err.message : err}`)
    } finally {
      updating = false
    }
    const now = await ytdlpVersion(ytdlp).catch(() => '')
    if (now && now !== version) {
      version = now
      hello()
    }
  }

  version = await ytdlpVersion(ytdlp)
  if (!version) throw new Error(`跑不動 yt-dlp：${ytdlp.join(' ')}`)
  log(`yt-relay ${VERSION}，yt-dlp ${version}，ffmpeg ${ffmpeg ?? '沒有'}`)
  await update(true)
  const updateTimer = setInterval(() => update(), HOUR)

  function connect() {
    if (stopped) return
    log(`連線到 ${wsUrl.href}`)
    const socket = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${config.token}` }, handshakeTimeout: 15_000 })
    ws = socket
    const alive = () => {
      clearTimeout(silenceTimer)
      silenceTimer = setTimeout(() => socket.terminate(), SILENCE_MS)
    }
    socket.on('open', () => {
      backoff = 1000
      alive()
      hello()
    })
    socket.on('ping', alive)
    socket.on('message', (data) => {
      alive()
      let message
      try {
        message = JSON.parse(data.toString())
      } catch {
        return
      }
      if (message.type === 'welcome') log(`已連上 hub（${message.version}），名稱 ${config.name}`)
      else if (message.type === 'job') start(message.job, socket)
      else if (message.type === 'cancel') running.get(message.job)?.abort()
    })
    socket.on('unexpected-response', (_req, res) => {
      log(`hub 拒絕連線：HTTP ${res.statusCode}${res.statusCode === 401 ? '（金鑰不對）' : ''}`)
      // 金鑰不對的話重連也沒用，等久一點
      if (res.statusCode === 401) backoff = 5 * 60_000
      socket.terminate()
    })
    socket.on('error', (err) => log(`連線錯誤：${err.message}`))
    socket.on('close', () => {
      clearTimeout(silenceTimer)
      if (ws === socket) ws = null
      for (const controller of running.values()) controller.abort()
      if (stopped) return
      const wait = Math.min(backoff, 5 * 60_000) * (0.75 + Math.random() * 0.5)
      log(`連線中斷，${Math.round(wait / 1000)} 秒後重連`)
      backoff = Math.min(backoff * 2, 60_000)
      reconnectTimer = setTimeout(connect, wait)
    })
  }

  /** @param {any} job @param {WebSocket} socket */
  async function start(job, socket) {
    const controller = new AbortController()
    running.set(job.id, controller)
    const dir = path.join(workDir, job.id)
    log(`工作 ${job.id}：${job.kind} ${job.url}`)
    let lastProgress = 0
    /** @param {object} progress */
    let checkUpdate = false
    const onProgress = (progress) => {
      if (Date.now() - lastProgress < 1000) return
      lastProgress = Date.now()
      if (ws === socket) send({ type: 'progress', job: job.id, ...progress })
    }
    try {
      await fsp.mkdir(dir, { recursive: true })
      const { result, file } = await runJob(job, {
        ytdlp,
        ffmpeg,
        cookies: config.cookies || undefined,
        dir,
        signal: controller.signal,
        onProgress,
      })
      if (file) await upload(job, file, controller.signal, onProgress)
      if (ws === socket) send({ type: 'result', job: job.id, result })
      log(`工作 ${job.id} 完成`)
    } catch (err) {
      if (controller.signal.aborted) {
        log(`工作 ${job.id} 已取消`)
      } else {
        const code = err instanceof JobError ? err.code : 'failed'
        const message = err instanceof Error ? err.message : String(err)
        log(`工作 ${job.id} 失敗（${code}）：${message}`)
        if (ws === socket) send({ type: 'failed', job: job.id, code, message })
        // 不明原因的失敗常常是 YouTube 改版，yt-dlp 要更新
        checkUpdate = code === 'failed' && Date.now() - lastUpdate > UPDATE_AFTER_FAILURE
      }
    } finally {
      running.delete(job.id)
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
      update(checkUpdate)
    }
  }

  /**
   * 分段上傳（見 hub 的 upload）：每段 8 MB，失敗就從 hub 說收到的位置重傳，連續失敗 5 次才放棄
   * @param {any} job @param {string} file @param {AbortSignal} signal
   * @param {(progress: object) => void} onProgress
   */
  async function upload(job, file, signal, onProgress) {
    const { size } = await fsp.stat(file)
    const url = new URL(job.upload.path.replace(/^\//, ''), base)
    const ext = path.extname(file).slice(1).toLowerCase()
    let offset = 0
    let failures = 0
    do {
      const length = Math.min(CHUNK, size - offset)
      /** @type {{ status: number, received?: number, detail: string }} */
      let reply
      try {
        reply = await putChunk(url, file, { offset, length, total: size, ext, key: job.upload.key }, signal)
      } catch (err) {
        if (signal.aborted) throw new JobError('cancelled')
        reply = { status: 0, detail: err instanceof Error ? err.message : String(err) }
      }
      if (reply.status === 204) {
        offset = reply.received ?? offset + length
        failures = 0
        onProgress({ stage: 'upload', downloaded: offset, total: size, percent: size ? Math.round((offset / size) * 1000) / 10 : 100 })
        continue
      }
      if (reply.status === 413) throw new JobError('too_large')
      // 工作已經不在了（被取消、hub 重開）
      if (reply.status === 403 || reply.status === 404) throw new JobError('failed', `上傳失敗：HTTP ${reply.status}`)
      if (++failures >= 5) throw new JobError('failed', `上傳失敗：${reply.detail || `HTTP ${reply.status}`}`)
      log(`上傳第 ${failures} 次失敗（${reply.detail || `HTTP ${reply.status}`}），${failures} 秒後重試`)
      if (typeof reply.received === 'number') offset = reply.received
      await new Promise((resolve) => setTimeout(resolve, failures * 1000))
      if (signal.aborted) throw new JobError('cancelled')
    } while (offset < size)
  }

  /**
   * @param {URL} url @param {string} file
   * @param {{ offset: number, length: number, total: number, ext: string, key: string }} chunk
   * @param {AbortSignal} signal
   * @returns {Promise<{ status: number, received?: number, detail: string }>}
   */
  function putChunk(url, file, { offset, length, total, ext, key }, signal) {
    return new Promise((resolve, reject) => {
      const request = (url.protocol === 'https:' ? https : http).request(url, {
        method: 'PUT',
        signal,
        timeout: 120_000,
        headers: {
          authorization: `Bearer ${config.token}`,
          'x-upload-key': key,
          'x-file-ext': ext,
          'x-offset': offset,
          'x-total': total,
          'content-type': 'application/octet-stream',
          'content-length': length,
        },
      })
      request.on('timeout', () => request.destroy(new Error('逾時')))
      request.on('response', (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => (body = (body + chunk).slice(0, 4096)))
        res.on('end', () => {
          const header = Number(res.headers['x-received'])
          let parsed = {}
          try {
            parsed = JSON.parse(body || '{}')
          } catch {
            // 反向代理的錯誤頁
          }
          const received = Number.isSafeInteger(header) ? header : /** @type {any} */ (parsed).received
          resolve({
            status: res.statusCode ?? 0,
            received: Number.isSafeInteger(received) ? received : undefined,
            detail: /** @type {any} */ (parsed).error?.message ?? '',
          })
        })
      })
      request.on('error', reject)
      if (length === 0) {
        request.end()
        return
      }
      const stream = fs.createReadStream(file, { start: offset, end: offset + length - 1 })
      stream.on('error', (err) => request.destroy(err))
      stream.pipe(request)
    })
  }

  connect()

  return {
    /** 停下來：斷線、放棄手上的工作 */
    async stop() {
      stopped = true
      clearInterval(updateTimer)
      clearTimeout(reconnectTimer)
      clearTimeout(silenceTimer)
      for (const controller of running.values()) controller.abort()
      ws?.close()
      while (running.size) await new Promise((resolve) => setTimeout(resolve, 20))
    },
    get connected() {
      return ws?.readyState === WebSocket.OPEN
    },
  }
}
