// 真的 worker（startWorker）+ 真的 hub，yt-dlp 換成 fixtures/fake-yt-dlp.js
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { startHub, until, WORKER_TOKEN } from './helpers.js'
import { startWorker } from '../src/worker/worker.js'

const FAKE = fileURLToPath(new URL('./fixtures/fake-yt-dlp.js', import.meta.url))

async function setup(t) {
  const h = await startHub()
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'yt-relay-worker-'))
  process.env.YT_RELAY_HOME = home
  const worker = await startWorker(
    { hub: h.base, token: WORKER_TOKEN, name: '測試機', slots: 2, cookies: '' },
    { log: () => {}, ytdlp: [process.execPath, FAKE], ffmpeg: 'ffmpeg', updates: false },
  )
  t.after(async () => {
    await worker.stop()
    await h.close()
    await fsp.rm(home, { recursive: true, force: true })
  })
  await until(async () => (await (await h.api('/api/workers')).json()).workers.length === 1)
  /** 建立工作並等它結束 */
  const run = async (body) => {
    const created = await h.api('/api/jobs', { method: 'POST', body })
    const job = await created.json()
    if (!created.ok) return job
    return (await h.api(`/api/jobs/${job.id}?wait=20`)).json()
  }
  return { h, worker, run }
}

test('worker downloads, uploads and reports', async (t) => {
  const { h, run } = await setup(t)
  const workers = (await (await h.api('/api/workers')).json()).workers
  assert.equal(workers[0].name, '測試機')
  assert.equal(workers[0].ytdlp, '2099.01.01')
  assert.equal(workers[0].slots, 2)

  const video = await run({ kind: 'video', url: 'https://youtu.be/jNQXAC9IVRw' })
  assert.equal(video.status, 'done', JSON.stringify(video.error))
  assert.equal(video.worker, '測試機')
  assert.equal(video.result.title, '測試影片 jNQXAC9IVRw')
  assert.equal(video.result.ext, 'mp4')
  assert.equal(video.result.width, 640)
  assert.equal(await (await h.api(`/api/jobs/${video.id}/file`)).text(), 'fake:jNQXAC9IVRw')

  const audio = await run({ kind: 'audio', url: 'https://youtu.be/jNQXAC9IVRw' })
  assert.equal(audio.status, 'done')
  assert.equal(audio.result.ext, 'm4a')
  assert.equal((await h.api(`/api/jobs/${audio.id}/file`)).headers.get('content-type'), 'audio/mp4')

  const info = await run({ kind: 'info', url: 'https://www.youtube.com/playlist?list=PLtest123', playlistEnd: 3 })
  assert.equal(info.status, 'done')
  assert.equal(info.result.type, 'playlist')
  assert.equal(info.result.title, '測試清單')
  assert.deepEqual(
    info.result.entries.map((e) => e.title),
    ['第 1 首', '第 2 首', '第 3 首'],
  )
})

test('worker reports why a video cannot be downloaded', async (t) => {
  const { run } = await setup(t)
  assert.equal((await run({ kind: 'audio', url: 'https://youtu.be/blocked0000' })).error.code, 'blocked')
  assert.equal((await run({ kind: 'audio', url: 'https://youtu.be/livestream0' })).error.code, 'live')
  const long = await run({ kind: 'video', url: 'https://youtu.be/longvideo00', maxDuration: 1200 })
  assert.equal(long.error.code, 'too_long')
  assert.match(long.error.detail, /上限 20 分鐘/)
  assert.equal((await run({ kind: 'video', url: 'https://youtu.be/jNQXAC9IVRw', maxBytes: 120 })).error.code, 'too_large')
})

test('worker stops a cancelled download', async (t) => {
  const { h } = await setup(t)
  const job = await (await h.api('/api/jobs', { method: 'POST', body: { kind: 'audio', url: 'https://youtu.be/slowvideo00' } })).json()
  await until(async () => (await (await h.api(`/api/jobs/${job.id}`)).json()).status === 'running')
  // 等 yt-dlp 進到下載那一步再取消
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal((await h.api(`/api/jobs/${job.id}`, { method: 'DELETE' })).status, 204)
  await until(async () => (await (await h.api('/api/workers')).json()).workers[0].busy === 0)
  const work = path.join(process.env.YT_RELAY_HOME, 'work')
  await until(async () => (await fsp.readdir(work)).length === 0)
})
