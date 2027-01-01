import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'

async function startServer() {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./helpers/fnos-server.mjs', import.meta.url))], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', data => resolve(Number(String(data).trim())))
    child.once('error', reject)
  })
  return { child, base: `http://127.0.0.1:${port}` }
}

function httpRequest({ method, url, headers, body }) {
  const args = ['-sS', '-i', '-X', method, '--max-time', '3']
  for (const [name, value] of Object.entries(headers || {})) args.push('-H', `${name}: ${value}`)
  if (body) args.push('--data-binary', body)
  args.push(url)
  const output = execFileSync('curl', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  const boundary = output.indexOf('\r\n\r\n')
  const head = output.slice(0, boundary).split('\r\n')
  const responseBody = output.slice(boundary + 4)
  return {
    status: Number(head[0].split(' ')[1]),
    headers: Object.fromEntries(head.slice(1).map(line => {
      const index = line.indexOf(':')
      return [line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim()]
    })),
    body: responseBody,
  }
}

function loadPlugin(base) {
  const file = new URL('../ani-kino-plugin-fnos/index.js', import.meta.url)
  const module = { exports: {} }
  const kv = new Map()
  const anikino = {
    log: { info: console.info, warn: console.warn, error: console.error },
    kv: { get: key => kv.get(key) || '', set: (key, value) => kv.set(key, value), delete: key => kv.delete(key) },
    crypto: {
      md5: value => createHash('md5').update(value).digest('hex'),
      sha256: value => createHash('sha256').update(value).digest('hex'),
    },
    createFilteredShelfPager: () => assert.fail,
    http: {
      request: httpRequest,
      failStatus(status, message) { throw new Error(message) },
    },
  }
  runInNewContext(readFileSync(file, 'utf8'), { module, anikino }, { filename: file.pathname })
  const src = { id: 'fnos', url: base, username: 'viewer', password: 'secret' }
  module.exports.testConnection(src, {})
  return { plugin: module.exports, src }
}

function readState(base) {
  return JSON.parse(httpRequest({ method: 'GET', url: base + '/__state', headers: {} }).body)
}

function setOfficialState(base, change) {
  httpRequest({
    method: 'POST', url: base + '/__official',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change),
  })
  return readState(base)
}

test('飞牛兼容模式通过原生签名接口回传分集进度、完成态和取消已看', async t => {
  const server = await startServer()
  t.after(() => server.child.kill())
  const { plugin, src } = loadPlugin(server.base)

  const stream = plugin.resolveStream(src, 'show', 'ep1')
  assert.match(stream.url, /\/Videos\/ep1\/stream/)
  plugin.reportProgress(src, 'ep1', 123.9, 3000.2, false)
  let state = readState(server.base)
  assert.equal(state.position, 123)
  assert.equal(state.duration, 3000)
  assert.equal(state.watched, false)
  assert.equal(state.compatReports.length, 0)
  const record = state.nativeRequests.find(item => item.path === '/v/api/v1/play/record')
  assert.equal(record.payload.item_guid, 'ep1')
  assert.equal(record.payload.media_guid, 'media-1')
  assert.equal(record.payload.video_guid, 'video-media-1')
  assert.equal(record.payload.audio_guid, 'audio-media-1')
  assert.equal(record.payload.play_link, '/v/api/v1/media/range/media-1')
  assert.equal(record.payload.resolution, '1080')
  assert.equal(record.payload.bitrate, 5000000)
  assert.equal(plugin.getPlaybackBookmark(src, 'show', 'ep1').positionSec, 123)

  plugin.reportStopped(src, 'ep1', 2990, 3000, true)
  state = readState(server.base)
  assert.equal(state.watched, true)
  assert.equal(plugin.getPlaybackBookmark(src, 'show', 'ep1').played, true)

  plugin.setPlayed(src, 'show', 'ep1', false)
  assert.equal(plugin.getPlaybackBookmark(src, 'show', 'ep1').played, false)
})

test('首次上报未经过拉流缓存时解析媒体 ID，官方端修改进度也可读出', async t => {
  const server = await startServer()
  t.after(() => server.child.kill())
  const { plugin, src } = loadPlugin(server.base)

  plugin.reportProgress(src, 'ep2', 45, 600, false)
  let state = readState(server.base)
  assert.equal(state.position, 45)
  assert.ok(state.nativeRequests.some(item => item.path === '/v/api/v1/play/info' && item.payload.item_guid === 'ep2'))
  assert.ok(state.nativeRequests.some(item => item.path === '/v/api/v1/play/record' && item.payload.media_guid === 'media-2'))

  state = setOfficialState(server.base, { position: 456, duration: 600, watched: false })
  assert.equal(plugin.getPlaybackBookmark(src, 'show', 'ep1').positionSec, 456)
  assert.equal(state.compatReports.length, 0)
})

test('原生写路由不可用时发送完整兼容播放会话并从错误返回', async t => {
  const server = await startServer()
  t.after(() => server.child.kill())
  const { plugin, src } = loadPlugin(server.base)
  plugin.resolveStream(src, 'show', 'ep1')
  setOfficialState(server.base, { nativeMode: 'unsupported' })

  plugin.reportStopped(src, 'ep1', 88, 600, false)
  const state = readState(server.base)
  assert.equal(state.compatReports.length, 1)
  const report = state.compatReports[0]
  assert.equal(report.path, '/Sessions/Playing/Stopped')
  assert.equal(report.payload.ItemId, 'ep1')
  assert.equal(report.payload.PositionTicks, 880000000)
  assert.ok(report.payload.PlaySessionId)
  assert.equal(report.payload.Failed, false)
})

test('原生接口业务错误和回读不一致都会返回失败，不再用兼容成功响应掩盖', async t => {
  const server = await startServer()
  t.after(() => server.child.kill())
  const { plugin, src } = loadPlugin(server.base)
  plugin.resolveStream(src, 'show', 'ep1')
  setOfficialState(server.base, { nativeMode: 'rejectNative' })
  assert.throws(() => plugin.reportStopped(src, 'ep1', 88, 600, false), /原生接口请求失败/)
  assert.equal(readState(server.base).compatReports.length, 0)
  setOfficialState(server.base, { nativeMode: 'ignoreNative' })
  assert.throws(() => plugin.reportStopped(src, 'ep1', 88, 600, false), /回读不一致/)
  assert.equal(readState(server.base).compatReports.length, 0)
})

test('兼容分集 ID 对应片源 ID 时，按季集查询原生分集 GUID 并核对片源后再写入', async t => {
  const server = await startServer()
  t.after(() => server.child.kill())
  const { plugin, src } = loadPlugin(server.base)
  const media = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const episode = '11111111111111111111111111111111'
  plugin.resolveStream(src, 'show', media)
  plugin.reportStopped(src, media, 326, 1420, false)
  let state = readState(server.base)
  assert.equal(state.position, 326)
  assert.equal(state.compatReports.length, 0)
  const record = state.nativeRequests.filter(item => item.path === '/v/api/v1/play/record').pop()
  assert.equal(record.payload.item_guid, episode)
  assert.equal(record.payload.media_guid, media)
  assert.ok(state.nativeRequests.some(item => item.path.startsWith('/v/api/v1/episode/list/')))

  setOfficialState(server.base, { nativeMode: 'wrongMedia' })
  const second = loadPlugin(server.base)
  assert.throws(() => second.plugin.reportStopped(second.src, media, 326, 1420, false), /media is not an item/)
  state = readState(server.base)
  assert.equal(state.compatReports.length, 0)
})
