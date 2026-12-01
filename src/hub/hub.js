// @ts-check
// hub：跑在伺服器上。呼叫端（網站、Discord bot）用 HTTP 建立下載工作，
// worker（家裡的電腦）用 WebSocket 連進來領工作，下載好再把檔案 PUT 回來，呼叫端再從 hub 拿檔案。
// 工作只放在記憶體，hub 重開時進行中的工作和下載好的檔案都會不見。

import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { WebSocketServer } from 'ws'

import { parseUrl, playlistUrl, videoUrl, watchInListUrl } from '../youtube.js'
import { MESSAGES, RETRYABLE, error, knownCode } from '../errors.js'
import { VERSION } from '../version.js'

const MINUTE = 60_000
/** 上傳時一段最大多少 */
const CHUNK_LIMIT = 64 * 1024 * 1024
const KINDS = ['video', 'audio', 'info']
/** @type {Record<string, string>} */
const TYPES = {
  mp4: 'video/mp4',
  m4a: 'audio/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  opus: 'audio/ogg',
  ogg: 'audio/ogg',
}

export const DEFAULTS = {
  /** 下載好的檔案留多久 */
  keepMs: 60 * MINUTE,
  /** info 工作的結果留多久 */
  infoKeepMs: 10 * MINUTE,
  /** 失敗的工作留多久（讓呼叫端查得到原因） */
  failedKeepMs: 10 * MINUTE,
  /** 排隊多久還沒輪到就放棄 */
  queueTimeoutMs: 10 * MINUTE,
  /** 一個工作在 worker 上最多跑多久 */
  jobTimeoutMs: 20 * MINUTE,
  /** 完全沒有 worker 時，排隊的工作再等多久（worker 可能正在重連） */
  noWorkerGraceMs: MINUTE,
  /** 同一個工作最多派幾次（換電腦重試、worker 斷線重派都算） */
  maxAttempts: 3,
  /** 所有檔案加起來的上限，超過就先刪最舊的 */
  maxStorageBytes: 4 * 1024 ** 3,
  /** 單一檔案的上限 */
  maxBytes: 1024 ** 3,
  /** 影片長度的上限（秒） */
  maxDuration: 4 * 3600,
  pingMs: 25_000,
  tickMs: 5_000,
}

/**
 * @typedef {{ name: string, digest: Buffer }} Token
 * @typedef {{
 *   id: string, name: string, version: string, ytdlp: string, kinds: Set<string>, slots: number,
 *   jobs: Set<string>, ready: boolean, alive: boolean, connectedAt: number, done: number, failed: number,
 *   ip: string, ws: import('ws').WebSocket
 * }} Worker
 * @typedef {{ maxDuration: number, maxBytes: number, maxHeight?: number, playlistEnd?: number }} JobOptions
 * @typedef {{
 *   id: string, kind: string, url: string, target: string, targetId: string, options: JobOptions, key: string,
 *   client: string, status: 'queued' | 'running' | 'done' | 'failed', createdAt: number, queuedAt: number,
 *   startedAt: number | null, finishedAt: number | null, noWorkerSince: number | null,
 *   conn: Worker | null, workerName: string | null, attempts: number, tried: Set<string>,
 *   progress: object | null, result: object | null, file: { path: string, ext: string, size: number } | null,
 *   upload: { path: string, ext: string, total: number, received: number, busy: boolean } | null,
 *   error: { code: string, message: string, detail?: string } | null, uploadKey: string | null,
 *   waiters: Set<() => void>, timer: NodeJS.Timeout | null
 * }} Job
 */

const sha256 = (/** @type {string} */ text) => createHash('sha256').update(text).digest()
const randomId = (bytes = 16) => randomBytes(bytes).toString('hex')

/**
 * "名稱:金鑰,金鑰2" → 金鑰清單。沒寫名稱的用 `<prefix><序號>`。
 * @param {string | undefined} text @param {string} prefix
 * @returns {Token[]}
 */
export function parseTokens(text, prefix) {
  return String(text ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry, index) => {
      const at = entry.indexOf(':')
      const name = at > 0 ? entry.slice(0, at).trim() : `${prefix}${index + 1}`
      const token = at > 0 ? entry.slice(at + 1).trim() : entry
      if (token.length < 16) throw new Error(`${prefix} 的金鑰至少要 16 個字（${name}）`)
      return { name, digest: sha256(token) }
    })
}

/**
 * @param {Token[]} tokens @param {string | undefined} header
 * @returns {string | null} 對上的金鑰名稱
 */
function authorize(tokens, header) {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? '')
  if (!match) return null
  const digest = sha256(match[1])
  let found = null
  for (const token of tokens) if (timingSafeEqual(token.digest, digest)) found ??= token.name
  return found
}

/** @param {unknown} a @param {unknown} b */
function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  return timingSafeEqual(sha256(a), sha256(b))
}

/** @param {unknown} value @param {number} max */
const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '')
/** @param {unknown} value */
const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
/** @param {unknown} value @param {number} min @param {number} max @param {number} fallback */
const int = (value, min, max, fallback) =>
  Number.isInteger(value) ? Math.min(Math.max(/** @type {number} */ (value), min), max) : fallback
/** @param {unknown} value */
const httpsUrl = (value) => (typeof value === 'string' && /^https:\/\/\S{1,2000}$/.test(value) ? value : '')

/**
 * @param {http.ServerResponse} res @param {number} status @param {unknown} body
 * @param {Record<string, string>} [headers]
 */
function send(res, status, body, headers = {}) {
  if (status === 204) {
    res.writeHead(204, headers).end()
    return
  }
  const json = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(json)
}

/** @param {http.ServerResponse} res @param {number} status @param {string} code @param {string} [message] */
const fail = (res, status, code, message) => send(res, status, { error: error(code, message) })

/** @param {http.IncomingMessage} req @param {number} limit */
async function readJson(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

export class Hub {
  /**
   * @param {Partial<typeof DEFAULTS> & {
   *   dataDir: string, clientTokens: Token[], workerTokens: Token[], log?: (...args: unknown[]) => void
   * }} options
   */
  constructor(options) {
    this.o = { ...DEFAULTS, ...options }
    if (!this.o.clientTokens.length) throw new Error('沒有設定 CLIENT_TOKENS')
    if (!this.o.workerTokens.length) throw new Error('沒有設定 WORKER_TOKENS')
    this.log = options.log ?? ((...args) => console.log(new Date().toISOString(), ...args))
    /** @type {Map<string, Job>} 依建立順序，也就是排隊的順序 */
    this.jobs = new Map()
    /** @type {Map<string, string>} 同樣的請求共用同一個工作 */
    this.byKey = new Map()
    /** @type {Set<Worker>} */
    this.workers = new Set()
    this.stored = 0
    /** @type {NodeJS.Timeout[]} */
    this.timers = []

    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        this.log('request failed', req.method, req.url, err)
        if (!res.headersSent) fail(res, 500, 'failed', '伺服器出錯了')
        else res.destroy()
      })
    })
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 })
    this.server.on('upgrade', (req, socket, head) => {
      const name = req.url === '/worker/ws' ? authorize(this.o.workerTokens, req.headers.authorization) : null
      if (!name) {
        socket.end(`HTTP/1.1 ${req.url === '/worker/ws' ? '401 Unauthorized' : '404 Not Found'}\r\nConnection: close\r\n\r\n`)
        return
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.connect(ws, req, name))
    })
  }

  /** @param {number} port @param {string} [host] */
  async listen(port, host) {
    // 檔案只有記憶體裡的工作認得，上次留下的都是孤兒。
    // 只清裡面的東西：容器裡的 /data 在根目錄底下，非 root 的使用者刪不掉資料夾本身
    await fsp.mkdir(this.o.dataDir, { recursive: true })
    for (const name of await fsp.readdir(this.o.dataDir))
      await fsp.rm(path.join(this.o.dataDir, name), { recursive: true, force: true })
    await new Promise((resolve) => this.server.listen(port, host, () => resolve(undefined)))
    this.timers.push(setInterval(() => this.ping(), this.o.pingMs), setInterval(() => this.tick(), this.o.tickMs))
    const address = this.server.address()
    return typeof address === 'object' && address ? address.port : port
  }

  async close() {
    for (const timer of this.timers) clearInterval(timer)
    for (const job of this.jobs.values()) if (job.timer) clearTimeout(job.timer)
    for (const worker of this.workers) worker.ws.terminate()
    this.server.closeAllConnections()
    await new Promise((resolve) => this.server.close(() => resolve(undefined)))
  }

  // ---- HTTP ----

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  async handle(req, res) {
    const raw = req.url ?? '/'
    const at = raw.indexOf('?')
    const pathname = at < 0 ? raw : raw.slice(0, at)
    const query = new URLSearchParams(at < 0 ? '' : raw.slice(at + 1))
    // 不解碼、不正規化：路徑只會有這些字，免得 %2e%2e 之類的繞過反向代理只開放的 /worker/
    if (!/^[A-Za-z0-9/_-]*$/.test(pathname)) return fail(res, 400, 'bad_request')
    const method = req.method ?? 'GET'

    if (pathname === '/healthz') return send(res, 200, { ok: true, version: VERSION, workers: this.workers.size })

    let match
    if ((match = /^\/worker\/jobs\/([0-9a-f]{32})\/file$/.exec(pathname)) && method === 'PUT') {
      if (!authorize(this.o.workerTokens, req.headers.authorization)) return fail(res, 401, 'unauthorized')
      return this.upload(req, res, match[1])
    }

    if (!pathname.startsWith('/api/')) return fail(res, 404, 'not_found', '沒有這個網址')
    const client = authorize(this.o.clientTokens, req.headers.authorization)
    if (!client) return fail(res, 401, 'unauthorized')

    if (pathname === '/api/jobs' && method === 'POST') return this.create(req, res, client)
    if (pathname === '/api/workers' && method === 'GET') return send(res, 200, this.status())
    if ((match = /^\/api\/jobs\/([0-9a-f]{32})(\/file)?$/.exec(pathname))) {
      const job = this.jobs.get(match[1])
      if (!job) return fail(res, 404, 'not_found')
      if (match[2]) {
        if (method === 'GET' || method === 'HEAD') return this.serve(req, res, job)
      } else if (method === 'GET') {
        return this.wait(req, res, job, int(Number(query.get('wait') ?? 0), 0, 120, 0))
      } else if (method === 'DELETE') {
        this.cancel(job)
        this.dispatch()
        return send(res, 204, null)
      }
    }
    return fail(res, 404, 'not_found', '沒有這個網址')
  }

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} client */
  async create(req, res, client) {
    let body
    try {
      body = await readJson(req, 16 * 1024)
    } catch {
      return fail(res, 400, 'bad_request')
    }
    const kind = body?.kind
    if (!KINDS.includes(kind)) return fail(res, 400, 'bad_request', 'kind 要是 video、audio 或 info')
    const parsed = parseUrl(body.url)
    if (!parsed || (kind !== 'info' && !parsed.videoId)) return fail(res, 400, 'bad_request', '不是 YouTube 影片的網址')
    // info 要的是清單（watch?v=…&list=… 也算清單），下載只看影片
    const playlist = kind === 'info' && parsed.listId
    const targetId = /** @type {string} */ (playlist ? parsed.listId : parsed.videoId)
    const url = !playlist ? videoUrl(targetId) : parsed.videoId ? watchInListUrl(parsed.videoId, targetId) : playlistUrl(targetId)

    /** @type {JobOptions} */
    const options = {
      maxDuration: int(body.maxDuration, 1, this.o.maxDuration, this.o.maxDuration),
      maxBytes: int(body.maxBytes, 1, this.o.maxBytes, this.o.maxBytes),
    }
    if (kind === 'video') options.maxHeight = int(body.maxHeight, 144, 2160, 1080)
    if (kind === 'info') options.playlistEnd = int(body.playlistEnd, 1, 500, 100)

    const key = `${kind} ${url} ${JSON.stringify(options)}`
    const existing = this.jobs.get(this.byKey.get(key) ?? '')
    if (existing && existing.status !== 'failed') return send(res, 200, this.view(existing))
    if (!this.capable(kind)) return fail(res, 503, 'no_worker')

    const now = Date.now()
    /** @type {Job} */
    const job = {
      id: randomId(),
      kind,
      url,
      target: playlist ? 'playlist' : 'video',
      targetId,
      options,
      key,
      client,
      status: 'queued',
      createdAt: now,
      queuedAt: now,
      startedAt: null,
      finishedAt: null,
      noWorkerSince: null,
      conn: null,
      workerName: null,
      attempts: 0,
      tried: new Set(),
      progress: null,
      result: null,
      file: null,
      upload: null,
      error: null,
      uploadKey: null,
      waiters: new Set(),
      timer: null,
    }
    this.jobs.set(job.id, job)
    this.byKey.set(key, job.id)
    this.log(`job ${job.id} ${kind} ${url} from ${client}`)
    this.dispatch()
    send(res, 202, this.view(job))
  }

  /** 等到工作結束或時間到再回應（long poll） @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {Job} job @param {number} seconds */
  async wait(req, res, job, seconds) {
    if (seconds > 0 && (job.status === 'queued' || job.status === 'running')) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer)
          job.waiters.delete(done)
          res.off('close', done)
          resolve(undefined)
        }
        const timer = setTimeout(done, seconds * 1000)
        job.waiters.add(done)
        res.on('close', done)
      })
      if (res.destroyed) return
    }
    send(res, 200, this.view(job))
  }

  /** @param {Job} job */
  view(job) {
    return {
      id: job.id,
      kind: job.kind,
      url: job.url,
      status: job.status,
      createdAt: new Date(job.createdAt).toISOString(),
      worker: job.workerName,
      attempts: job.attempts,
      progress: job.status === 'running' ? job.progress : null,
      result: job.result,
      error: job.error,
    }
  }

  status() {
    let queued = 0
    let running = 0
    for (const job of this.jobs.values()) {
      if (job.status === 'queued') queued++
      if (job.status === 'running') running++
    }
    return {
      version: VERSION,
      queued,
      running,
      workers: [...this.workers]
        .filter((w) => w.ready)
        .map((w) => ({
          name: w.name,
          version: w.version,
          ytdlp: w.ytdlp,
          kinds: [...w.kinds],
          slots: w.slots,
          busy: w.jobs.size,
          connectedAt: new Date(w.connectedAt).toISOString(),
          done: w.done,
          failed: w.failed,
        })),
    }
  }

  /**
   * worker 把下載好的檔案分段傳上來：每段帶 x-offset（這段從哪裡開始）和 x-total（整個檔案多大），
   * 一段一個請求，才不會被反向代理的請求時間上限（Traefik 預設 60 秒）切斷，斷了也能從 x-received 接著傳。
   * @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} id
   */
  async upload(req, res, id) {
    const job = this.jobs.get(id)
    if (!job || job.status !== 'running' || job.kind === 'info') return fail(res, 404, 'not_found')
    if (!sameSecret(req.headers['x-upload-key'], job.uploadKey)) return fail(res, 403, 'unauthorized')
    const ext = String(req.headers['x-file-ext'] ?? '').toLowerCase()
    const offset = Number(req.headers['x-offset'] ?? 0)
    const total = Number(req.headers['x-total'])
    const length = Number(req.headers['content-length'])
    if (
      !/^[a-z0-9]{1,5}$/.test(ext) ||
      ![offset, total, length].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      length > CHUNK_LIMIT ||
      offset + length > total
    )
      return fail(res, 400, 'bad_request', '上傳的標頭不對')
    if (total > job.options.maxBytes) return fail(res, 413, 'too_large')

    if (offset === 0) {
      // 從頭開始（或重來）：先把整個檔案的空間算進去
      this.dropUpload(job)
      this.removeFile(job)
      this.makeRoom(total)
      job.upload = { path: path.join(this.o.dataDir, `${job.id}-${randomId(4)}.${ext}`), ext, total, received: 0, busy: false }
      this.stored += total
    }
    const upload = job.upload
    if (!upload || upload.busy || upload.ext !== ext || upload.total !== total || upload.received !== offset)
      return send(res, 409, { error: error('bad_request', '上傳的位置不對'), received: upload?.received ?? 0 })

    upload.busy = true
    const uploadKey = job.uploadKey
    let size = 0
    const limit = new Transform({
      transform(chunk, _encoding, callback) {
        size += chunk.length
        callback(size > length ? new Error('too long') : null, chunk)
      },
    })
    try {
      await pipeline(req, limit, fs.createWriteStream(upload.path, { flags: offset === 0 ? 'w' : 'a' }))
    } catch {
      size = -1
    }
    upload.busy = false
    // 上傳的時候工作可能被取消，或是 worker 斷線後已經改派給別台
    if (job.upload !== upload || job.uploadKey !== uploadKey) {
      await fsp.rm(upload.path, { force: true })
      return fail(res, 409, 'cancelled')
    }
    if (size !== length) {
      // 寫到一半的丟掉，下一次從同一個位置重傳
      await fsp.truncate(upload.path, upload.received).catch(() => {})
      if (!res.destroyed) send(res, 400, { error: error('bad_request', '上傳中斷'), received: upload.received })
      return
    }
    upload.received += size
    if (upload.received === upload.total) {
      job.file = { path: upload.path, ext, size: upload.total }
      job.upload = null
    }
    send(res, 204, null, { 'x-received': String(upload.received) })
  }

  /** 傳到一半的檔案不要了 @param {Job} job */
  dropUpload(job) {
    if (!job.upload) return
    this.stored -= job.upload.total
    fs.rm(job.upload.path, { force: true }, () => {})
    job.upload = null
  }

  /** 送檔案給呼叫端，支援 Range @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {Job} job */
  serve(req, res, job) {
    if (job.status !== 'done' || !job.file) return fail(res, 404, 'not_found', '檔案還沒下載好')
    const { path: file, ext, size } = job.file
    const etag = `"${job.id}"`
    /** @type {Record<string, string | number>} */
    const headers = {
      'content-type': TYPES[ext] ?? 'application/octet-stream',
      'accept-ranges': 'bytes',
      'content-disposition': `inline; filename="${job.targetId}.${ext}"`,
      'cache-control': 'private, max-age=3600',
      etag,
    }
    let start = 0
    let end = size - 1
    let status = 200
    const range = req.headers.range
    const ifRange = req.headers['if-range']
    if (range && (!ifRange || ifRange === etag)) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
      if (match && (match[1] || match[2])) {
        if (match[1]) {
          start = Number(match[1])
          end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
        } else {
          start = Math.max(size - Number(match[2]), 0)
        }
        if (start >= size || start > end) {
          res.writeHead(416, { 'content-range': `bytes */${size}` }).end()
          return
        }
        status = 206
        headers['content-range'] = `bytes ${start}-${end}/${size}`
      }
    }
    headers['content-length'] = end - start + 1
    res.writeHead(status, headers)
    if (req.method === 'HEAD' || size === 0) {
      res.end()
      return
    }
    // 被刪掉的檔案在讀完之前都還在（Linux 等到最後一個人關檔才真的刪）
    pipeline(fs.createReadStream(file, { start, end }), res).catch(() => {})
  }

  // ---- worker ----

  /** @param {import('ws').WebSocket} ws @param {http.IncomingMessage} req @param {string} tokenName */
  connect(ws, req, tokenName) {
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()
    /** @type {Worker} */
    const worker = {
      id: randomId(4),
      name: tokenName,
      version: '',
      ytdlp: '',
      kinds: new Set(),
      slots: 1,
      jobs: new Set(),
      ready: false,
      alive: true,
      connectedAt: Date.now(),
      done: 0,
      failed: 0,
      ip: forwarded || req.socket.remoteAddress || '',
      ws,
    }
    this.workers.add(worker)
    ws.on('pong', () => (worker.alive = true))
    ws.on('message', (data, binary) => {
      worker.alive = true
      if (binary) return
      let message
      try {
        message = JSON.parse(data.toString())
      } catch {
        return
      }
      if (message && typeof message === 'object') this.onMessage(worker, message)
    })
    ws.on('close', () => this.disconnect(worker))
    ws.on('error', () => {})
  }

  /** @param {Worker} worker @param {any} message */
  onMessage(worker, message) {
    if (message.type === 'hello') {
      worker.name = text(message.name, 40).trim() || worker.name
      worker.version = text(message.version, 40)
      worker.ytdlp = text(message.ytdlp, 40)
      worker.kinds = new Set((Array.isArray(message.kinds) ? message.kinds : []).filter((k) => KINDS.includes(k)))
      worker.slots = int(message.slots, 1, 8, 1)
      worker.ready = true
      this.log(`worker ${worker.name} (${worker.ip}) ready: ${[...worker.kinds].join(',')} x${worker.slots}, yt-dlp ${worker.ytdlp}`)
      this.sendTo(worker, { type: 'welcome', version: VERSION })
      this.dispatch()
      return
    }

    const job = this.jobs.get(text(message.job, 64))
    if (!job || job.conn !== worker || job.status !== 'running') return

    if (message.type === 'progress') {
      job.progress = {
        stage: text(message.stage, 20),
        percent: num(message.percent),
        downloaded: num(message.downloaded),
        total: num(message.total),
        speed: num(message.speed),
        eta: num(message.eta),
      }
    } else if (message.type === 'result') {
      if (job.kind !== 'info' && !job.file) {
        this.finishFailed(job, 'failed', '沒有收到檔案', true)
      } else {
        worker.done++
        this.finish(job, this.cleanResult(job, message.result ?? {}))
      }
      this.dispatch()
    } else if (message.type === 'failed') {
      worker.failed++
      this.finishFailed(job, knownCode(message.code), text(message.message, 500), true)
      this.dispatch()
    }
  }

  /** @param {Worker} worker */
  disconnect(worker) {
    this.workers.delete(worker)
    if (worker.ready) this.log(`worker ${worker.name} (${worker.ip}) disconnected`)
    for (const id of worker.jobs) {
      const job = this.jobs.get(id)
      if (job) this.finishFailed(job, 'worker_lost', '', true)
    }
    this.dispatch()
  }

  /** @param {Worker} worker @param {object} message */
  sendTo(worker, message) {
    if (worker.ws.readyState === worker.ws.OPEN) worker.ws.send(JSON.stringify(message))
  }

  ping() {
    for (const worker of this.workers) {
      if (!worker.alive) {
        worker.ws.terminate()
        continue
      }
      worker.alive = false
      worker.ws.ping()
    }
  }

  // ---- 排程 ----

  /** 有沒有連著、做得了這種工作的 worker @param {string} kind @param {Set<string>} [except] 不算這些名稱 */
  capable(kind, except) {
    for (const w of this.workers) if (w.ready && w.kinds.has(kind) && !except?.has(w.name)) return true
    return false
  }

  /** 選一台 worker：先挑還沒試過這個工作的，再挑最閒的 @param {Job} job */
  pick(job) {
    const able = [...this.workers].filter((w) => w.ready && w.kinds.has(job.kind))
    const untried = able.filter((w) => !job.tried.has(w.name))
    const pool = untried.length ? untried : able
    let best = null
    for (const w of pool) {
      if (w.jobs.size >= w.slots) continue
      if (!best || w.jobs.size / w.slots < best.jobs.size / best.slots) best = w
    }
    return best
  }

  dispatch() {
    for (const job of this.jobs.values()) {
      if (job.status !== 'queued') continue
      const worker = this.pick(job)
      if (worker) this.assign(job, worker)
    }
  }

  /** @param {Job} job @param {Worker} worker */
  assign(job, worker) {
    job.status = 'running'
    job.conn = worker
    job.workerName = worker.name
    job.attempts++
    job.tried.add(worker.name)
    job.startedAt = Date.now()
    job.progress = null
    job.uploadKey = randomId()
    worker.jobs.add(job.id)
    job.timer = setTimeout(() => {
      this.finishFailed(job, 'timeout', '', false)
      this.dispatch()
    }, this.o.jobTimeoutMs)
    this.log(`job ${job.id} → ${worker.name} (attempt ${job.attempts})`)
    this.sendTo(worker, {
      type: 'job',
      job: {
        id: job.id,
        kind: job.kind,
        url: job.url,
        options: job.options,
        upload: { path: `/worker/jobs/${job.id}/file`, key: job.uploadKey },
      },
    })
  }

  /** 工作不在 worker 上跑了 @param {Job} job @param {boolean} cancel 要不要叫 worker 停下來 */
  release(job, cancel) {
    if (job.timer) clearTimeout(job.timer)
    job.timer = null
    if (job.conn) {
      if (cancel) this.sendTo(job.conn, { type: 'cancel', job: job.id })
      job.conn.jobs.delete(job.id)
      job.conn = null
    }
    job.uploadKey = null
    this.dropUpload(job)
  }

  /** @param {Job} job @param {object} result */
  finish(job, result) {
    this.release(job, false)
    job.status = 'done'
    job.result = result
    job.finishedAt = Date.now()
    this.log(`job ${job.id} done by ${job.workerName}${job.file ? ` (${job.file.size} bytes)` : ''}`)
    this.notify(job)
  }

  /**
   * @param {Job} job @param {string} code @param {string} detail worker 給的細節，只記在 log 和 error.detail
   * @param {boolean} retry 可以重試的失敗要不要重新排隊
   */
  finishFailed(job, code, detail, retry) {
    if (job.status === 'done' || job.status === 'failed') return
    const running = job.status === 'running'
    this.release(job, running && code !== 'worker_lost')
    // 被擋、出錯的換一台沒試過的；斷線的先排回去，等它重連（一直沒有 worker 的話 tick 會放棄）
    const elsewhere = code === 'worker_lost' || this.capable(job.kind, job.tried)
    if (retry && RETRYABLE.has(code) && job.attempts < this.o.maxAttempts && elsewhere) {
      this.log(`job ${job.id} ${code} on ${job.workerName}, queued again${detail ? `: ${detail}` : ''}`)
      job.status = 'queued'
      job.queuedAt = Date.now()
      return
    }
    this.removeFile(job)
    job.status = 'failed'
    job.error = { ...error(code), ...(detail ? { detail } : {}) }
    job.finishedAt = Date.now()
    if (this.byKey.get(job.key) === job.id) this.byKey.delete(job.key)
    this.log(`job ${job.id} failed: ${code}${detail ? ` (${detail})` : ''}`)
    this.notify(job)
  }

  /** @param {Job} job */
  cancel(job) {
    if (job.status === 'queued' || job.status === 'running') this.finishFailed(job, 'cancelled', '', false)
    this.remove(job)
  }

  /** @param {Job} job */
  notify(job) {
    for (const waiter of [...job.waiters]) waiter()
  }

  /** @param {Job} job */
  removeFile(job) {
    if (!job.file) return
    this.stored -= job.file.size
    fs.rm(job.file.path, { force: true }, () => {})
    job.file = null
  }

  /** @param {Job} job */
  remove(job) {
    this.dropUpload(job)
    this.removeFile(job)
    this.jobs.delete(job.id)
    if (this.byKey.get(job.key) === job.id) this.byKey.delete(job.key)
  }

  /** 空間不夠就從最舊的檔案開始刪 @param {number} bytes */
  makeRoom(bytes) {
    while (this.stored + bytes > this.o.maxStorageBytes) {
      let oldest = null
      for (const job of this.jobs.values())
        if (job.status === 'done' && job.file && (!oldest || /** @type {number} */ (job.finishedAt) < /** @type {number} */ (oldest.finishedAt)))
          oldest = job
      if (!oldest) return
      this.log(`job ${oldest.id} evicted to make room`)
      this.remove(oldest)
    }
  }

  tick() {
    const now = Date.now()
    for (const job of [...this.jobs.values()]) {
      if (job.status === 'queued') {
        if (this.capable(job.kind)) job.noWorkerSince = null
        else job.noWorkerSince ??= now
        if (job.noWorkerSince !== null && now - job.noWorkerSince > this.o.noWorkerGraceMs)
          this.finishFailed(job, 'no_worker', '', false)
        else if (now - job.queuedAt > this.o.queueTimeoutMs) this.finishFailed(job, 'timeout', '排隊太久', false)
      } else if (job.status === 'done') {
        const keep = job.kind === 'info' ? this.o.infoKeepMs : this.o.keepMs
        if (now - /** @type {number} */ (job.finishedAt) > keep) this.remove(job)
      } else if (job.status === 'failed') {
        if (now - /** @type {number} */ (job.finishedAt) > this.o.failedKeepMs) this.remove(job)
      }
    }
    this.dispatch()
  }

  /** worker 給的結果只留認得的欄位 @param {Job} job @param {any} r */
  cleanResult(job, r) {
    const base = {
      id: job.targetId,
      title: text(r.title, 500),
      uploader: text(r.uploader, 200),
      duration: num(r.duration),
      thumbnail: httpsUrl(r.thumbnail),
    }
    if (job.kind === 'info') {
      const entries = Array.isArray(r.entries) ? r.entries : []
      return {
        ...base,
        type: job.target,
        entries: entries
          .filter((e) => e && typeof e.id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(e.id))
          .slice(0, job.options.playlistEnd)
          .map((e) => ({ id: e.id, title: text(e.title, 500), uploader: text(e.uploader, 200), duration: num(e.duration) })),
      }
    }
    const file = /** @type {NonNullable<Job['file']>} */ (job.file)
    return { ...base, width: num(r.width), height: num(r.height), ext: file.ext, size: file.size }
  }
}

export { MESSAGES }
