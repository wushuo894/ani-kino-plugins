import { createServer } from 'node:http'
import { createHash } from 'node:crypto'

const SIGN_KEY = 'NDzZTVxnRKP8Z0jXg1VAMonaG8akvh'
const SIGN_SECRET = '16CCEB3D-AB42-077D-36A1-F355324E4237'
const MAPPED_MEDIA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const MAPPED_EPISODE = '11111111111111111111111111111111'
const WRONG_MEDIA = 'ffffffffffffffffffffffffffffffff'
const MAPPED_SERIES = 'cccccccccccccccccccccccccccccccc'
const MAPPED_SEASON = 'dddddddddddddddddddddddddddddddd'

function digest(value) {
  return createHash('md5').update(value).digest('hex')
}

const state = {
  position: 0,
  duration: 0,
  watched: false,
  updatedAt: 1760000000,
  media: { ep1: 'media-1', ep2: 'media-2', [MAPPED_EPISODE]: MAPPED_MEDIA },
  nativeMode: 'normal',
  compatReports: [],
  nativeRequests: [],
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

function rawBody(req) {
  return new Promise(resolve => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => resolve(body))
  })
}

function validSignature(req, path, body) {
  const header = req.headers.authx || ''
  const fields = Object.fromEntries(header.split('&').map(pair => pair.split('=')))
  const expected = digest(`${SIGN_KEY}_${path}_${fields.nonce}_${fields.timestamp}_${digest(body)}_${SIGN_SECRET}`)
  return fields.sign === expected && /^[1-9]\d{5}$/.test(fields.nonce || '')
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  const body = await rawBody(req)
  let payload = {}
  try { payload = body ? JSON.parse(body) : {} } catch (_) { return json(res, 400, { code: 400, msg: 'invalid json' }) }

  if (path === '/__state') return json(res, 200, {
    position: state.position,
    duration: state.duration,
    watched: state.watched,
    updatedAt: state.updatedAt,
    nativeMode: state.nativeMode,
    compatReports: state.compatReports,
    nativeRequests: state.nativeRequests,
  })
  if (path === '/__official') {
    Object.assign(state, payload)
    if (!('updatedAt' in payload)) state.updatedAt += 1
    return json(res, 200, { ok: true })
  }

  if (path === '/Users/AuthenticateByName' && req.method === 'POST') {
    if (payload.Username !== 'viewer' || payload.Pw !== 'secret') return json(res, 401, {})
    return json(res, 200, { AccessToken: 'compat-token', User: { Id: 'user' } })
  }
  if (path === '/Users/user/Views') return json(res, 200, { Items: [{ Id: 'library', Name: '影视' }] })
  if (path === '/Users/user/Items/ep1' || path === '/Users/user/Items/ep2') {
    const episode = path.endsWith('ep1') ? 'ep1' : 'ep2'
    return json(res, 200, {
      Id: episode, Type: 'Episode', Name: episode, RunTimeTicks: String(state.duration * 10000000),
      MediaSources: [{
        Id: 'compat-' + episode, Width: 1920, Height: 1080, BitRate: 5000000,
        MediaStreams: [{ Type: 'Video', Height: 1080, BitRate: 5000000 }],
      }],
      UserData: {
        PlaybackPositionTicks: String(state.position * 10000000), Played: state.watched,
        LastPlayedDate: new Date(state.updatedAt * 1000).toISOString(),
      },
    })
  }
  if (path === '/Users/user/Items/' + MAPPED_MEDIA) {
    return json(res, 200, {
      Id: MAPPED_MEDIA, Type: 'Episode', Name: 'mapped', SeriesId: MAPPED_SERIES, SeasonId: MAPPED_SEASON,
      ParentIndexNumber: 1, IndexNumber: 11, RunTimeTicks: String(state.duration * 10000000),
      MediaSources: [{ Id: MAPPED_MEDIA, Width: 1920, Height: 1080, BitRate: 5000000 }],
      UserData: {
        PlaybackPositionTicks: String(state.position * 10000000), Played: state.watched,
        LastPlayedDate: new Date(state.updatedAt * 1000).toISOString(),
      },
    })
  }
  if (path.startsWith('/Sessions/Playing/')) {
    state.compatReports.push({ path, payload, signature: req.headers.authx || '' })
    if (path.endsWith('/Stopped')) {
      state.position = Math.floor(Number(payload.PositionTicks || 0) / 10000000)
      state.updatedAt += 1
    }
    return json(res, 204, {})
  }
  if (path.startsWith('/Users/user/PlayedItems/')) return json(res, 204, {})

  if (path.startsWith('/v/api/')) {
    state.nativeRequests.push({ path, method: req.method, payload })
    if (!validSignature(req, path, body)) return json(res, 200, { code: 5000, msg: 'invalid sign' })
  }
  if (path === '/v/api/v2/user/loginByPassword') {
    const hashed = createHash('sha256').update('secret').digest('hex')
    if (payload.username !== 'viewer' || payload.password !== hashed) return json(res, 200, { code: 400, msg: 'bad credentials' })
    return json(res, 200, { code: 0, data: { token: 'native-token' } })
  }
  if (req.headers.authorization !== 'native-token') return json(res, 401, { code: 401, msg: 'unauthorized' })
  if (path === '/v/api/v1/episode/list/' + MAPPED_SEASON) {
    return json(res, 200, { code: 0, data: [
      { guid: MAPPED_EPISODE, season_number: 1, episode_number: 11, file_name: 'mapped.mkv' },
    ] })
  }
  if (state.nativeMode === 'unsupported' && path === '/v/api/v1/play/record') {
    return json(res, 404, { code: 404, msg: 'not found' })
  }
  if (path === '/v/api/v1/play/info') {
    if (payload.item_guid === MAPPED_EPISODE) {
      return json(res, 200, { code: 0, data: {
        item_guid: MAPPED_EPISODE, media_guid: state.nativeMode === 'wrongMedia' ? WRONG_MEDIA : MAPPED_MEDIA,
        video_guid: 'video-' + MAPPED_MEDIA, audio_guid: 'audio-' + MAPPED_MEDIA, subtitle_guid: '',
      } })
    }
    if (payload.item_guid === MAPPED_MEDIA) return json(res, 200, { code: -6, msg: 'media is not an item' })
    const media = state.media[payload.item_guid]
    if (!media) return json(res, 200, { code: 404, msg: 'item not found' })
    return json(res, 200, { code: 0, data: {
      item_guid: payload.item_guid, media_guid: media, video_guid: 'video-' + media,
      audio_guid: 'audio-' + media, subtitle_guid: '',
    } })
  }
  if (path === '/v/api/v1/play/record') {
    if (payload.media_guid !== state.media[payload.item_guid]) return json(res, 200, { code: 400, msg: 'media mismatch' })
    if (payload.item_guid === MAPPED_MEDIA) return json(res, 200, { code: 400, msg: 'item must be episode guid' })
    if (state.nativeMode === 'rejectNative') return json(res, 200, { code: 400, msg: 'rejected record' })
    for (const field of ['video_guid', 'audio_guid', 'subtitle_guid', 'play_link', 'resolution', 'bitrate']) {
      if (!(field in payload)) return json(res, 200, { code: 400, msg: 'missing ' + field })
    }
    if (state.nativeMode !== 'ignoreNative') {
      state.position = payload.ts
      state.duration = payload.duration
      state.watched = false
      state.updatedAt += 1
    }
    return json(res, 200, { code: 0, data: true })
  }
  if (path.startsWith('/v/api/v1/item/') && path !== '/v/api/v1/item/watched') {
    return json(res, 200, { code: 0, data: {
      guid: path.split('/').pop(), ts: state.position, duration: state.duration,
      watched: state.watched, is_watched: state.watched,
    } })
  }
  if (path === '/v/api/v1/item/watched') {
    state.watched = req.method === 'POST'
    if (state.watched) state.position = state.duration
    state.updatedAt += 1
    return json(res, 200, { code: 0, data: true })
  }
  if (path === '/v/api/v1/play/list') {
    return json(res, 200, { code: 0, data: [{
      episode_guid: 'ep1', guid: 'ep1', ts: state.position, duration: state.duration,
      watched: state.watched, update_time: state.updatedAt,
    }] })
  }
  return json(res, 404, { code: 404, msg: 'not found' })
})

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(String(server.address().port) + '\n')
})

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)))
}
