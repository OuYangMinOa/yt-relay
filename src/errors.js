// @ts-check
// 失敗原因的代碼。hub 回給呼叫端的是 {error: {code, message}}，呼叫端看 code 決定怎麼跟使用者說。

/** @type {Record<string, string>} */
export const MESSAGES = {
  bad_request: '請求的格式不對',
  unauthorized: '金鑰不對',
  not_found: '找不到這個工作',
  no_worker: '下載用的電腦都沒開',
  age_restricted: '這部影片有年齡限制，沒辦法下載',
  blocked: 'YouTube 暫時擋下了下載用的電腦，請過一陣子再試',
  unavailable: '找不到這部影片，可能是私人、會員限定或已刪除',
  not_started: '直播或首播還沒開始，沒辦法下載',
  live: '直播沒辦法下載',
  too_long: '影片太長',
  too_large: '檔案太大',
  timeout: '下載太久',
  worker_lost: '下載用的電腦斷線了',
  cancelled: '已取消',
  failed: 'YouTube 暫時下載不了，請稍後再試',
}

/** 換一台電腦（或同一台重連後）再試可能會成功的 */
export const RETRYABLE = new Set(['blocked', 'failed', 'timeout', 'worker_lost'])

/** @param {unknown} code */
export const knownCode = (code) => (typeof code === 'string' && code in MESSAGES ? code : 'failed')

/** @param {string} code @param {string} [message] */
export const error = (code, message) => ({ code, message: message || MESSAGES[code] || MESSAGES.failed })

export class JobError extends Error {
  /** @param {string} code @param {string} [message] */
  constructor(code, message) {
    super(message || MESSAGES[code] || code)
    this.code = code
  }
}

/**
 * yt-dlp 的錯誤訊息 → 代碼
 * @param {string} stderr
 */
export function classify(stderr) {
  const has = (/** @type {string[]} */ words) => words.some((w) => stderr.includes(w))
  if (has(['confirm your age', 'age-restricted', 'inappropriate for some users'])) return 'age_restricted'
  if (has(['not a bot', 'HTTP Error 429', 'Too Many Requests'])) return 'blocked'
  if (has(['Private video', 'members-only', 'Join this channel', 'Video unavailable', 'This video is unavailable', 'does not exist']))
    return 'unavailable'
  if (has(['live event will begin', 'Premieres in', 'This live event'])) return 'not_started'
  if (has(['larger than max-filesize'])) return 'too_large'
  return 'failed'
}
