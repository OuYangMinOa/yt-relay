// @ts-check
// 從使用者貼的網址找出 YouTube 影片或播放清單的 id。
// 交給 yt-dlp 的網址一律用 id 自己組，不直接傳使用者給的字串。

const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'])
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
const LIST_ID = /^[A-Za-z0-9_-]{2,64}$/

/**
 * @param {string} input
 * @returns {{ videoId: string | null, listId: string | null } | null} 不是 YouTube 的網址就是 null
 */
export function parseUrl(input) {
  for (const word of String(input ?? '').split(/\s+/)) {
    const found = parseOne(word)
    if (found) return found
  }
  return null
}

/** @param {string} word */
function parseOne(word) {
  if (!word) return null
  let url
  try {
    url = new URL(word.includes('://') ? word : `https://${word}`)
  } catch {
    return null
  }
  if (!['http:', 'https:'].includes(url.protocol) || !HOSTS.has(url.hostname)) return null

  const segments = url.pathname.split('/').filter(Boolean)
  let videoId = null
  if (url.hostname === 'youtu.be') videoId = segments[0] ?? null
  else if (segments.length === 1 && segments[0] === 'watch') videoId = url.searchParams.get('v')
  else if (['shorts', 'live', 'embed', 'v'].includes(segments[0] ?? '')) videoId = segments[1] ?? null
  else if (!(segments.length === 1 && segments[0] === 'playlist')) return null

  if (videoId !== null && !VIDEO_ID.test(videoId)) videoId = null
  let listId = url.searchParams.get('list')
  if (listId !== null && !LIST_ID.test(listId)) listId = null
  return videoId || listId ? { videoId, listId } : null
}

/** @param {string} id */
export const videoUrl = (id) => `https://www.youtube.com/watch?v=${id}`

/** @param {string} id */
export const playlistUrl = (id) => `https://www.youtube.com/playlist?list=${id}`

/** 影片加清單：合輯（RD 開頭的清單）只能這樣開 @param {string} videoId @param {string} listId */
export const watchInListUrl = (videoId, listId) => `https://www.youtube.com/watch?v=${videoId}&list=${listId}`
