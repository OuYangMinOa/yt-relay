// 測試用的假 yt-dlp：看影片 id 決定要成功、失敗還是慢慢來
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const has = (flag) => args.includes(flag)
const value = (flag) => args[args.indexOf(flag) + 1]

if (has('--version')) {
  console.log('2099.01.01')
  process.exit(0)
}
if (has('-U')) {
  console.log('yt-dlp is up to date (2099.01.01)')
  process.exit(0)
}

const url = new URL(has('--load-info-json') ? JSON.parse(fs.readFileSync(value('--load-info-json'), 'utf8')).webpage_url : args.at(-1))
const id = url.searchParams.get('v')
const list = url.searchParams.get('list')

if (has('-J')) {
  if (id === 'blocked0000') {
    console.error('ERROR: [youtube] blocked0000: Sign in to confirm you’re not a bot. Use --cookies-from-browser')
    process.exit(1)
  }
  if (list && has('--flat-playlist')) {
    const count = Number(value('--playlist-end'))
    const entries = Array.from({ length: 5 }, (_, i) => ({ id: `entry000${i}xx`, title: `第 ${i + 1} 首`, duration: 60 + i }))
    console.log(JSON.stringify({ _type: 'playlist', id: list, title: '測試清單', uploader: 'tester', entries: entries.slice(0, count) }))
    process.exit(0)
  }
  console.log(
    JSON.stringify({
      id,
      webpage_url: url.href,
      title: `測試影片 ${id}`,
      uploader: 'tester',
      duration: id === 'longvideo00' ? 99999 : 10,
      is_live: id === 'livestream0',
      width: 640,
      height: 360,
      thumbnail: 'https://i.ytimg.com/vi/test/hqdefault.jpg',
      requested_formats: [{ filesize: 100 }, { filesize_approx: 50 }],
    }),
  )
  process.exit(0)
}

if (has('--load-info-json')) {
  const dir = value('-P')
  const ext = has('-f') ? 'm4a' : 'mp4'
  const finish = () => {
    console.log('[yt-relay-progress] downloading 50 100 NA 1000 1')
    console.log('[yt-relay-progress] finished 100 100 NA NA NA')
    fs.writeFileSync(path.join(dir, `media.${ext}`), `fake:${id}`)
    console.log(`[yt-relay-file] ${id}`)
  }
  if (id === 'slowvideo00') setTimeout(finish, 30_000)
  else finish()
}
