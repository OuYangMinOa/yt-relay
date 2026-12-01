import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import WebSocket from 'ws'

import { startHub, fakeWorker, until, CLIENT_TOKEN, WORKER_TOKEN } from './helpers.js'
import { Hub, parseTokens } from '../src/hub/hub.js'

const VIDEO = 'https://www.youtube.com/watch?v=jNQXAC9IVRw'

test('runs a download job end to end', async (t) => {
  const h = await startHub()
  t.after(() => h.close())
  const worker = await fakeWorker(h.base)

  const created = await h.api('/api/jobs', { method: 'POST', body: { kind: 'video', url: `看 ${VIDEO}&t=3`, maxDuration: 1200 } })
  assert.equal(created.status, 202)
  const job = await created.json()
  assert.equal(job.url, VIDEO)

  const { job: assigned } = await worker.next('job')
  assert.equal(assigned.id, job.id)
  assert.equal(assigned.options.maxDuration, 1200)
  assert.equal(assigned.options.maxHeight, 1080)

  // 長輪詢等結果
  const waiting = h.api(`/api/jobs/${job.id}?wait=10`).then((r) => r.json())
  worker.send({ type: 'progress', job: job.id, stage: 'download', percent: 50 })
  await until(async () => (await (await h.api(`/api/jobs/${job.id}`)).json()).progress?.percent === 50)

  // 分三段傳，中間有一段位置不對
  const content = Buffer.from('0123456789'.repeat(10))
  assert.equal((await worker.upload(assigned, content.subarray(0, 40), { total: 100 })).status, 204)
  const wrong = await worker.upload(assigned, content.subarray(50, 60), { offset: 50, total: 100 })
  assert.equal(wrong.status, 409)
  assert.equal((await wrong.json()).received, 40)
  assert.equal((await h.api(`/api/jobs/${job.id}/file`)).status, 404)
  const second = await worker.upload(assigned, content.subarray(40, 70), { offset: 40, total: 100 })
  assert.equal(second.headers.get('x-received'), '70')
  assert.equal((await worker.upload(assigned, content.subarray(70), { offset: 70, total: 100 })).status, 204)
  worker.send({ type: 'result', job: job.id, result: { title: '動物園', uploader: 'jawed', duration: 19, width: 320, height: 240, thumbnail: 'javascript:alert(1)' } })

  const done = await waiting
  assert.equal(done.status, 'done')
  assert.deepEqual(done.result, { id: 'jNQXAC9IVRw', title: '動物園', uploader: 'jawed', duration: 19, thumbnail: '', width: 320, height: 240, ext: 'mp4', size: 100 })

  const file = await h.api(`/api/jobs/${job.id}/file`)
  assert.equal(file.status, 200)
  assert.equal(file.headers.get('content-type'), 'video/mp4')
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), content)

  const part = await h.api(`/api/jobs/${job.id}/file`, { headers: { range: 'bytes=10-19' } })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), 'bytes 10-19/100')
  assert.equal(await part.text(), '0123456789')
  const tail = await h.api(`/api/jobs/${job.id}/file`, { headers: { range: 'bytes=-5' } })
  assert.equal(await tail.text(), '56789')
  assert.equal((await h.api(`/api/jobs/${job.id}/file`, { headers: { range: 'bytes=100-' } })).status, 416)

  // 同樣的請求直接拿到同一個工作
  const again = await h.api('/api/jobs', { method: 'POST', body: { kind: 'video', url: 'https://youtu.be/jNQXAC9IVRw', maxDuration: 1200 } })
  assert.equal(again.status, 200)
  assert.equal((await again.json()).id, job.id)

  // 刪掉之後就沒了
  assert.equal((await h.api(`/api/jobs/${job.id}`, { method: 'DELETE' })).status, 204)
  assert.equal((await h.api(`/api/jobs/${job.id}/file`)).status, 404)
  await worker.close()
})

test('rejects bad requests and wrong tokens', async (t) => {
  const h = await startHub()
  t.after(() => h.close())

  assert.equal((await h.api('/api/workers', { token: 'wrong-token-0123456789' })).status, 401)
  assert.equal((await h.api('/api/workers', { token: WORKER_TOKEN })).status, 401)
  assert.equal((await fetch(`${h.base}/api/workers`)).status, 401)
  // fetch 會自己把 %2e%2e 解掉，用 http 送原樣的路徑
  const raw = await new Promise((resolve, reject) =>
    http.get({ host: '127.0.0.1', port: new URL(h.base).port, path: '/worker/%2e%2e/api/workers', headers: { authorization: `Bearer ${CLIENT_TOKEN}` } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject),
  )
  assert.equal(raw, 400)
  assert.equal((await h.api('/api/jobs', { method: 'POST', body: { kind: 'video' } })).status, 400)
  assert.equal((await h.api('/api/jobs', { method: 'POST', body: { kind: 'zip', url: VIDEO } })).status, 400)
  assert.equal((await h.api('/api/jobs', { method: 'POST', body: { kind: 'video', url: 'https://evil.com/watch?v=jNQXAC9IVRw' } })).status, 400)

  // 沒有 worker
  const none = await h.api('/api/jobs', { method: 'POST', body: { kind: 'audio', url: VIDEO } })
  assert.equal(none.status, 503)
  assert.equal((await none.json()).error.code, 'no_worker')

  // worker 金鑰不對連不上
  const ws = new WebSocket(`${h.base.replace('http', 'ws')}/worker/ws`, { headers: { authorization: 'Bearer wrong-token-0123456789' } })
  const status = await new Promise((resolve) => ws.on('unexpected-response', (_req, res) => resolve(res.statusCode)))
  assert.equal(status, 401)

  // 只會音訊的 worker 不接影片
  const worker = await fakeWorker(h.base, { kinds: ['audio'] })
  assert.equal((await h.api('/api/jobs', { method: 'POST', body: { kind: 'video', url: VIDEO } })).status, 503)
  const workers = await (await h.api('/api/workers')).json()
  assert.equal(workers.workers.length, 1)
  assert.deepEqual(workers.workers[0].kinds, ['audio'])
  await worker.close()
})

test('moves the job to another worker when one is blocked or disconnects', async (t) => {
  const h = await startHub()
  t.after(() => h.close())
  const a = await fakeWorker(h.base, { name: 'a' })
  const created = await (await h.api('/api/jobs', { method: 'POST', body: { kind: 'audio', url: VIDEO } })).json()
  const first = await a.next('job')

  // 只有一台的時候被擋就直接失敗……先接上第二台，被擋的就會換過去
  const b = await fakeWorker(h.base, { name: 'b' })
  a.send({ type: 'failed', job: created.id, code: 'blocked', message: 'Sign in to confirm' })
  const second = await b.next('job')
  assert.equal(second.job.id, first.job.id)
  // 舊的上傳金鑰不能用了
  assert.equal((await a.upload(first.job, 'x')).status, 403)

  // b 斷線：工作回到排隊，派給還沒試過的……兩台都試過了，就給還連著的 a
  await b.close()
  const third = await a.next('job')
  assert.equal(third.job.id, created.id)
  assert.equal((await (await h.api(`/api/jobs/${created.id}`)).json()).attempts, 3)

  // 第三次也失敗就放棄
  a.send({ type: 'failed', job: created.id, code: 'failed', message: 'boom' })
  await until(async () => (await (await h.api(`/api/jobs/${created.id}`)).json()).status === 'failed')
  const failed = await (await h.api(`/api/jobs/${created.id}`)).json()
  assert.equal(failed.error.code, 'failed')
  assert.equal(failed.error.detail, 'boom')

  // 失敗的工作不會被重複使用
  const retry = await h.api('/api/jobs', { method: 'POST', body: { kind: 'audio', url: VIDEO } })
  assert.equal(retry.status, 202)
  assert.notEqual((await retry.json()).id, created.id)
  await a.close()
})

test('does not retry problems with the video itself', async (t) => {
  const h = await startHub()
  t.after(() => h.close())
  const a = await fakeWorker(h.base, { name: 'a' })
  const b = await fakeWorker(h.base, { name: 'b' })
  const created = await (await h.api('/api/jobs', { method: 'POST', body: { kind: 'audio', url: VIDEO } })).json()
  const worker = await Promise.race([a.next('job').then(() => a), b.next('job').then(() => b)])
  worker.send({ type: 'failed', job: created.id, code: 'age_restricted' })
  const done = await (await h.api(`/api/jobs/${created.id}?wait=5`)).json()
  assert.equal(done.status, 'failed')
  assert.equal(done.error.code, 'age_restricted')
  assert.equal(done.attempts, 1)
  await a.close()
  await b.close()
})

test('queues jobs until a worker is free and cancels them', async (t) => {
  const h = await startHub()
  t.after(() => h.close())
  const worker = await fakeWorker(h.base)
  const one = await (await h.api('/api/jobs', { method: 'POST', body: { kind: 'audio', url: VIDEO } })).json()
  const two = await (await h.api('/api/jobs', { method: 'POST', body: { kind: 'audio', url: 'https://youtu.be/aBc-_12345x' } })).json()
  assert.equal((await worker.next('job')).job.id, one.id)
  assert.equal((await (await h.api(`/api/jobs/${two.id}`)).json()).status, 'queued')

  // 取消跑到一半的工作：worker 收到 cancel，下一個工作補上
  assert.equal((await h.api(`/api/jobs/${one.id}`, { method: 'DELETE' })).status, 204)
  assert.equal((await worker.next('cancel')).job, one.id)
  assert.equal((await worker.next('job')).job.id, two.id)
  await worker.close()
})

test('gives up on queued jobs when every worker is gone', async (t) => {
  const h = await startHub({ noWorkerGraceMs: 100 })
  t.after(() => h.close())
  const worker = await fakeWorker(h.base)
  const created = await (await h.api('/api/jobs', { method: 'POST', body: { kind: 'info', url: 'https://www.youtube.com/playlist?list=PL123456789' } })).json()
  assert.equal(created.url, 'https://www.youtube.com/playlist?list=PL123456789')
  await worker.next('job')
  await worker.close()
  const done = await (await h.api(`/api/jobs/${created.id}?wait=5`)).json()
  assert.equal(done.status, 'failed')
  assert.equal(done.error.code, 'no_worker')
})

test('rejects uploads over the size limit', async (t) => {
  const h = await startHub()
  t.after(() => h.close())
  const worker = await fakeWorker(h.base)
  const created = await (await h.api('/api/jobs', { method: 'POST', body: { kind: 'audio', url: VIDEO, maxBytes: 10 } })).json()
  const { job } = await worker.next('job')
  assert.equal((await worker.upload(job, 'more than ten bytes')).status, 413)
  assert.equal((await worker.upload(job, 'short', { total: 11 })).status, 413)
  // 沒有檔案就回報完成，算失敗（只有一台，不重試）
  worker.send({ type: 'result', job: created.id, result: {} })
  const done = await (await h.api(`/api/jobs/${created.id}?wait=5`)).json()
  assert.equal(done.status, 'failed')
  assert.equal(done.error.code, 'failed')
  await worker.close()
})

test('clears old files without removing the data folder itself', async (t) => {
  // 容器裡的 /data 在根目錄底下，hub 刪不掉資料夾本身，只能清裡面
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yt-relay-data-'))
  await fsp.writeFile(path.join(dataDir, 'old.mp4'), 'x')
  await fsp.mkdir(path.join(dataDir, 'old-dir'))
  const hub = new Hub({
    dataDir,
    clientTokens: parseTokens(CLIENT_TOKEN, 'client'),
    workerTokens: parseTokens(WORKER_TOKEN, 'worker'),
    log: () => {},
  })
  const rm = fsp.rm
  t.mock.method(fsp, 'rm', async (target, options) => {
    if (path.resolve(target) === path.resolve(dataDir)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    return rm(target, options)
  })
  await hub.listen(0, '127.0.0.1')
  t.after(async () => {
    await hub.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  assert.deepEqual(await fsp.readdir(dataDir), [])
})
