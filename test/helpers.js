import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import WebSocket from 'ws'

import { Hub, parseTokens } from '../src/hub/hub.js'

export const CLIENT_TOKEN = 'client-token-0123456789'
export const WORKER_TOKEN = 'worker-token-0123456789'

/** 開一個 hub，埠號隨機 */
export async function startHub(options = {}) {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yt-relay-hub-'))
  const hub = new Hub({
    dataDir,
    clientTokens: parseTokens(`web:${CLIENT_TOKEN}`, 'client'),
    workerTokens: parseTokens(`home:${WORKER_TOKEN}`, 'worker'),
    log: () => {},
    tickMs: 50,
    ...options,
  })
  const port = await hub.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${port}`
  return {
    hub,
    base,
    /** 呼叫端的 API */
    api(pathname, { method = 'GET', body, token = CLIENT_TOKEN, headers = {} } = {}) {
      return fetch(base + pathname, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      })
    },
    async close() {
      await hub.close()
      await fsp.rm(dataDir, { recursive: true, force: true })
    },
  }
}

/** 假的 worker：直接講 WebSocket 協定，工作怎麼處理由測試決定 */
export async function fakeWorker(base, { name = 'fake', kinds = ['video', 'audio', 'info'], slots = 1, token = WORKER_TOKEN } = {}) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/worker/ws`, { headers: { authorization: `Bearer ${token}` } })
  const inbox = []
  const waiting = []
  ws.on('message', (data) => {
    const message = JSON.parse(data.toString())
    const waiter = waiting.findIndex((w) => w.type === message.type)
    if (waiter >= 0) waiting.splice(waiter, 1)[0].resolve(message)
    else inbox.push(message)
  })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  const worker = {
    ws,
    send: (message) => ws.send(JSON.stringify(message)),
    /** 等下一則這種訊息 */
    next(type, timeout = 2000) {
      const index = inbox.findIndex((m) => m.type === type)
      if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0])
      return new Promise((resolve, reject) => {
        const entry = { type, resolve }
        waiting.push(entry)
        setTimeout(() => {
          const i = waiting.indexOf(entry)
          if (i >= 0) {
            waiting.splice(i, 1)
            reject(new Error(`沒等到 ${type}`))
          }
        }, timeout)
      })
    },
    /** 把檔案傳上去 */
    upload(job, content, { ext = 'mp4', key = job.upload.key, offset = 0, total } = {}) {
      return fetch(base + job.upload.path, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${token}`,
          'x-upload-key': key,
          'x-file-ext': ext,
          'x-offset': String(offset),
          'x-total': String(total ?? offset + Buffer.byteLength(content)),
        },
        body: content,
      })
    },
    close() {
      ws.close()
      return new Promise((resolve) => ws.once('close', resolve))
    },
  }
  worker.send({ type: 'hello', name, version: 'test', ytdlp: '2099.01.01', kinds, slots })
  await worker.next('welcome')
  return worker
}

/** 等到條件成立 */
export async function until(check, timeout = 3000) {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error('等太久了')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
