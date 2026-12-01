import test from 'node:test'
import assert from 'node:assert/strict'

import { parseUrl } from '../src/youtube.js'
import { classify } from '../src/errors.js'

test('reads video and playlist ids', () => {
  const cases = [
    ['https://www.youtube.com/watch?v=jNQXAC9IVRw', 'jNQXAC9IVRw', null],
    ['https://youtube.com/watch?feature=share&v=jNQXAC9IVRw&t=10', 'jNQXAC9IVRw', null],
    ['m.youtube.com/watch?v=jNQXAC9IVRw', 'jNQXAC9IVRw', null],
    ['https://music.youtube.com/watch?v=jNQXAC9IVRw&list=RDAMVM1', 'jNQXAC9IVRw', 'RDAMVM1'],
    ['https://youtu.be/jNQXAC9IVRw?si=abc', 'jNQXAC9IVRw', null],
    ['https://www.youtube.com/shorts/aBc-_12345x', 'aBc-_12345x', null],
    ['https://www.youtube.com/live/aBc-_12345x?feature=share', 'aBc-_12345x', null],
    ['看這個 https://youtu.be/jNQXAC9IVRw 笑死', 'jNQXAC9IVRw', null],
    ['https://www.youtube.com/playlist?list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG', null, 'PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG'],
  ]
  for (const [input, videoId, listId] of cases) assert.deepEqual(parseUrl(input), { videoId, listId }, input)

  for (const bad of [
    'https://www.threads.com/@a/post/X',
    'https://evil.com/watch?v=jNQXAC9IVRw',
    'https://youtube.com.evil.com/watch?v=jNQXAC9IVRw',
    'https://www.youtube.com/@channel',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/watch?v=--rm-rf-xx;',
    'https://www.youtube.com/playlist?list=a;b',
    'https://youtu.be/',
    'ftp://youtu.be/jNQXAC9IVRw',
    '',
  ])
    assert.equal(parseUrl(bad), null, bad)
})

test('explains yt-dlp failures', () => {
  assert.equal(classify('ERROR: [youtube] x: Sign in to confirm you’re not a bot.'), 'blocked')
  assert.equal(classify('ERROR: [youtube] x: Sign in to confirm your age.'), 'age_restricted')
  assert.equal(classify("ERROR: [youtube] x: Private video. Sign in if you've been granted access"), 'unavailable')
  assert.equal(classify('ERROR: [youtube] x: Video unavailable'), 'unavailable')
  assert.equal(classify('ERROR: [youtube] x: Premieres in 2 hours'), 'not_started')
  assert.equal(classify('ERROR: something else'), 'failed')
})
