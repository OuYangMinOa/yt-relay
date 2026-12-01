// @ts-check
// 在這台電腦上用 yt-dlp 做一個工作。
// 下載分兩步：先 -J 拿影片資訊（順便檢查長度、直播、大小），再用 --load-info-json 照同一份資訊下載，
// YouTube 只解析一次。

import fsp from 'node:fs/promises'
import path from 'node:path'

import { JobError, classify } from '../errors.js'
import { run } from './tools.js'

const MARK_PROGRESS = '[yt-relay-progress]'
const MARK_FILE = '[yt-relay-file]'

/**
 * @typedef {{ id: string, kind: 'video' | 'audio' | 'info', url: string,
 *   options: { maxDuration: number, maxBytes: number, maxHeight?: number, playlistEnd?: number } }} Job
 * @typedef {{ stage: string, percent?: number | null, downloaded?: number | null, total?: number | null,
 *   speed?: number | null, eta?: number | null }} Progress
 * @typedef {{ ytdlp: string[], ffmpeg: string | null, cookies?: string, dir: string, signal: AbortSignal,
 *   onProgress: (progress: Progress) => void }} Context
 */

/** 每個 yt-dlp 指令都帶的參數 @param {Context} ctx */
function common(ctx) {
  const args = [
    '--ignore-config',
    '--no-colors',
    '--encoding',
    'utf-8',
    '--socket-timeout',
    '30',
    '--retries',
    '5',
    '--js-runtimes',
    `node:${process.execPath}`,
  ]
  if (ctx.ffmpeg) args.push('--ffmpeg-location', ctx.ffmpeg)
  if (ctx.cookies) args.push('--cookies', ctx.cookies)
  return args
}

/** @param {Job} job */
export function formatArgs(job) {
  if (job.kind === 'video')
    // iPhone 相簿要 H.264 + AAC 的 mp4
    return ['-S', `res:${job.options.maxHeight ?? 1080},vcodec:h264,acodec:m4a`, '--merge-output-format', 'mp4', '--remux-video', 'mp4']
  // m4a 每個瀏覽器都放得出來
  return ['-f', 'bestaudio[ext=m4a]/bestaudio/best']
}

/**
 * @param {string[]} ytdlp @param {string[]} args @param {Context} ctx
 * @param {(line: string) => void} [onLine]
 */
async function ytdlp(ytdlp, args, ctx, onLine) {
  const result = await run(ytdlp, args, { signal: ctx.signal, onLine })
  if (result.code !== 0) {
    const reason = result.stderr.split(/\r?\n/).filter((l) => l.startsWith('ERROR')).pop() || result.stderr.trim().split(/\r?\n/).pop()
    throw new JobError(classify(result.stderr), reason?.slice(0, 300))
  }
  return result
}

/** @param {any} data */
const uploader = (data) => data.uploader || data.channel || ''

/**
 * @param {Job} job @param {Context} ctx
 * @returns {Promise<{ result: object, file?: string }>}
 */
export async function runJob(job, ctx) {
  if (job.kind === 'info') return { result: await info(job, ctx) }
  return download(job, ctx)
}

/** 播放清單（或單一影片）的資訊 @param {Job} job @param {Context} ctx */
async function info(job, ctx) {
  const args = [...common(ctx), '-J', '--flat-playlist', '--playlist-end', String(job.options.playlistEnd ?? 100), job.url]
  const { stdout } = await ytdlp(ctx.ytdlp, args, ctx)
  const data = JSON.parse(stdout)
  const entries = data._type === 'playlist' ? data.entries ?? [] : [data]
  return {
    title: data.title ?? '',
    uploader: uploader(data),
    duration: data.duration ?? null,
    thumbnail: data.thumbnail ?? '',
    entries: entries
      .filter((/** @type {any} */ e) => e?.id)
      .map((/** @type {any} */ e) => ({ id: e.id, title: e.title ?? '', uploader: uploader(e), duration: e.duration ?? null })),
  }
}

/** @param {Job} job @param {Context} ctx */
async function download(job, ctx) {
  const { maxDuration, maxBytes } = job.options
  const format = formatArgs(job)

  // 1. 影片資訊
  const { stdout } = await ytdlp(ctx.ytdlp, [...common(ctx), '--no-playlist', ...format, '-J', job.url], ctx)
  const data = JSON.parse(stdout)
  if (data.live_status === 'is_upcoming') throw new JobError('not_started')
  if (data.is_live || data.live_status === 'is_live' || data.live_status === 'post_live') throw new JobError('live')
  if (typeof data.duration === 'number' && data.duration > maxDuration)
    throw new JobError('too_long', `影片 ${Math.ceil(data.duration / 60)} 分鐘，上限 ${Math.floor(maxDuration / 60)} 分鐘`)
  const formats = data.requested_formats ?? [data]
  const estimate = formats.reduce((/** @type {number} */ sum, /** @type {any} */ f) => sum + (f.filesize || f.filesize_approx || 0), 0)
  if (estimate > maxBytes) throw new JobError('too_large')
  const infoFile = path.join(ctx.dir, 'info.json')
  await fsp.writeFile(infoFile, stdout)

  // 2. 下載。影片和聲音分開下載時，進度要把前面下載完的加上去
  let finished = 0
  let current = 0
  let total = estimate
  let done = false
  /** @param {string} line */
  const onLine = (line) => {
    if (line.startsWith(MARK_FILE)) done = true
    if (!line.startsWith(MARK_PROGRESS)) return
    const [status, downloaded, size, sizeEstimate, speed, eta] = line
      .slice(MARK_PROGRESS.length)
      .trim()
      .split(' ')
      .map((v, i) => (i === 0 ? v : Number(v)))
    const bytes = Number(downloaded) || 0
    const fileTotal = Number(size) || Number(sizeEstimate) || 0
    if (status === 'finished') {
      finished += fileTotal || bytes
      current = 0
      total = Math.max(total, finished)
    } else {
      current = bytes
      total = Math.max(total, finished + Math.max(fileTotal, current))
    }
    ctx.onProgress({
      stage: 'download',
      downloaded: finished + current,
      total: total || null,
      percent: total ? Math.min(99, Math.round(((finished + current) / total) * 1000) / 10) : null,
      speed: Number(speed) || null,
      eta: Number(eta) || null,
    })
  }
  const args = [
    ...common(ctx),
    '--load-info-json',
    infoFile,
    ...format,
    '--no-mtime',
    '--max-filesize',
    String(maxBytes),
    '--newline',
    '--progress',
    '--progress-template',
    `download:${MARK_PROGRESS} %(progress.status)s %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s`,
    '--print',
    `after_move:${MARK_FILE} %(id)s`,
    '-P',
    ctx.dir,
    '-o',
    'media.%(ext)s',
  ]
  const result = await ytdlp(ctx.ytdlp, args, ctx, onLine)

  // 路徑可能有中文，不靠 yt-dlp 印出來的字找檔案
  const names = (await fsp.readdir(ctx.dir)).filter((n) => /^media\.[a-z0-9]{1,5}$/i.test(n))
  if (!done || names.length !== 1) {
    if (/larger than max-filesize/.test(result.stdout + result.stderr)) throw new JobError('too_large')
    throw new JobError('failed', `yt-dlp 沒有產生檔案 (${names.join(', ') || '沒有檔案'})`)
  }
  const file = path.join(ctx.dir, names[0])
  return {
    file,
    result: {
      title: data.title ?? '',
      uploader: uploader(data),
      duration: data.duration ?? null,
      thumbnail: data.thumbnail ?? '',
      width: data.width ?? null,
      height: data.height ?? null,
    },
  }
}
