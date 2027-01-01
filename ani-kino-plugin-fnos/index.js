/**
 * AniKino 官方插件：飞牛影视 (fnOS)
 *
 * 设计说明：
 * 1. 基于飞牛私有云（fnOS）影视应用的 HTTP API 协议实现，所有接口路径集中定义在 ENDPOINTS 常量中；
 *    如遇飞牛固件大版本调整接口路径，仅需修改 ENDPOINTS 或对应映射函数并发布新版 .akpkg 即可热更新。
 * 2. 运行于 AniKino 内置的纯 Go JavaScript 沙箱（dop251/goja），通过宿主注入的 anikino 对象执行：
 *    - anikino.http.request(...)：发起受控网络请求（自动沿用宿主代理策略并强制锁定 User-Agent）
 *    - anikino.crypto.*：MD5 / SHA256 / HMAC / Base64 / RSA / AES / UUID 等加解密能力
 *    - anikino.kv.*：按插件隔离的本地轻量持久化缓存（用于缓存登录 Token）
 *    - anikino.imageProxyUrl(sourceId, rawUrl)：将需鉴权的远端海报转为本机回环缓存代理地址
 */

// 飞牛影视 API 端点映射表（相对于 <url>/<appName> 根路径）
const ENDPOINTS = {
  login: '/api/v1/login',              // 账号密码登录获取 Token
  mediaDbList: '/api/v1/mediadb/list', // 读取当前用户可见的媒体库
  legacyMdbList: '/api/v1/mdb/list',   // 旧版媒体库接口
  mediaDbSum: '/api/v1/mediadb/sum',  // 读取媒体库作品计数
  itemList: '/api/v1/item/list',       // 分页获取媒体库下或全库作品列表
  itemDetail: '/api/v1/item',          // 获取单部作品详情（/{guid}）
  seasonList: '/api/v1/season/list',   // 获取剧集分季列表（/{guid}）
  episodeList: '/api/v1/episode/list', // 获取指定季的分集列表（/{seasonGuid}）
  playInfo: '/api/v1/play/info',       // 根据作品或单集取得媒体 GUID
  stream: '/api/v1/stream',           // 获取媒体流和外挂字幕元数据
  playList: '/api/v1/play/list',       // 获取继续观看 / 最近播放记录
  playRecord: '/api/v1/play/record',   // 上报播放进度与完成状态
  itemWatched: '/api/v1/item/watched', // 手动标记作品或单集已看/未看
  search: '/api/v1/search/list',      // 关键字全库搜索
  legacySearch: '/api/v1/search',     // 旧版搜索接口
  image: '/api/v1/sys/img',            // 海报/剧照相对路径前缀
  mediaRange: '/api/v1/media/range',  // 按媒体 GUID 读取原画
  directVideo: '/api/v1/media/direct', // 旧版原画路径
  subtitleDownload: '/api/v1/subtitle/dl',
}

/**
 * 规范化飞牛影视服务根地址，自动拼接应用路径前缀（默认 /v）。
 * @param {object} src 播放源配置对象
 * @returns {string} 不带末尾斜杠的完整服务根地址
 */
function normalizeBaseURL(src) {
  const raw = String((src && src.url) || '').trim().replace(/\/+$/, '')
  if (!raw) throw new Error('请填写飞牛影视服务器地址')
  const prefix = String((src && src.extra && src.extra.appName) || 'v').trim().replace(/^\/+|\/+$/g, '')
  if (!prefix) return raw
  // 若用户已在地址末尾填过 /v，避免重复拼接
  if (raw.endsWith('/' + prefix)) return raw
  return raw + '/' + prefix
}

/**
 * 生成当前播放源（地址 + 用户名维度）的 Token 本地缓存键。
 * @param {object} src 播放源配置对象
 * @returns {string}
 */
function tokenCacheKey(src) {
  const base = normalizeBaseURL(src)
  const user = String((src && src.username) || '').trim()
  return 'token:' + anikino.crypto.md5(base + '|' + user)
}

/**
 * 构造飞牛鉴权请求头（同时携带 Authorization 与 Cookie，兼容不同固件版本）。
 * 注意：User-Agent 由宿主强制锁定，插件不设置 UA。
 * @param {string} token 登录令牌
 * @returns {Record<string, string>}
 */
function buildAuthHeaders(token) {
  const headers = {
    Accept: 'application/json',
  }
  if (token) {
    headers['Authorization'] = token
    headers['Cookie'] = 'mode=relay; fnos-token=' + token
  }
  return headers
}

/**
 * 安全解析 JSON 字符串，解析失败时返回空对象避免抛出未捕获异常。
 * @param {string} body HTTP 响应体文本
 * @returns {object}
 */
function parseJSONSafe(body) {
  if (!body) return {}
  try {
    return JSON.parse(body)
  } catch (_) {
    return {}
  }
}

/**
 * 发起单次 HTTP 请求（底层走宿主 anikino.http.request）。
 * @param {object} src 播放源配置
 * @param {string} method HTTP 方法
 * @param {string} path 相对路径或完整 URL
 * @param {object} [opts] 可选参数：token / headers / json / timeoutMs
 * @returns {{status: number, headers: object, data: object, rawBody: string}}
 */
function doRequest(src, method, path, opts) {
  opts = opts || {}
  const base = normalizeBaseURL(src)
  const fullURL = path.indexOf('http://') === 0 || path.indexOf('https://') === 0 ? path : base + path
  const headers = Object.assign({}, buildAuthHeaders(opts.token || ''), opts.headers || {})
  let bodyStr = ''
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    bodyStr = JSON.stringify(opts.json)
  }
  const resp = anikino.http.request({
    method: method,
    url: fullURL,
    headers: headers,
    body: bodyStr,
    timeoutMs: opts.timeoutMs || 15000,
    skipTlsVerify: Boolean(src && src.skipTlsVerify),
  })
  const parsed = parseJSONSafe(resp.body)
  return { status: resp.status, headers: resp.headers || {}, data: parsed, rawBody: resp.body }
}

/**
 * 从登录响应体或响应头中提取有效 Token（兼容 token / accessToken / Authorization）。
 * @param {object} res doRequest 返回值
 * @returns {string}
 */
function extractToken(res) {
  const d = res.data && (res.data.data || res.data)
  if (d && typeof d.token === 'string' && d.token) return d.token
  if (d && typeof d.accessToken === 'string' && d.accessToken) return d.accessToken
  if (res.headers && res.headers['authorization']) return res.headers['authorization']
  return ''
}

/**
 * 使用账号密码登录飞牛影视并将 Token 写入插件隔离缓存。
 * @param {object} src 播放源配置
 * @returns {string} 登录令牌
 */
function login(src) {
  const username = String((src && src.username) || '').trim()
  const password = String((src && src.password) || '')
  if (!username || !password) {
    throw new Error('请填写飞牛账号与密码')
  }
  const res = doRequest(src, 'POST', ENDPOINTS.login, {
    json: {
      app_name: 'trimemedia-web',
      username: username,
      password: password,
    },
  })
  if (res.status >= 400 || (res.data && res.data.code !== undefined && res.data.code !== 0 && res.data.code !== 200)) {
    const msg = (res.data && (res.data.msg || res.data.message)) || ('HTTP ' + res.status)
    if (res.status >= 400) anikino.http.failStatus(res.status, '飞牛登录失败：' + msg)
    throw new Error('飞牛登录失败：' + msg)
  }
  const token = extractToken(res)
  if (!token) {
    throw new Error('飞牛登录成功但未返回有效 Token')
  }
  anikino.kv.set(tokenCacheKey(src), token)
  return token
}

const NATIVE_SIGN_KEY = 'NDzZTVxnRKP8Z0jXg1VAMonaG8akvh'
const NATIVE_SIGN_SECRET = '16CCEB3D-AB42-077D-36A1-F355324E4237'
const nativeMediaCache = new Map()
const nativeUnsupportedSources = new Set()

function validJSON(text) {
  try {
    JSON.parse(text)
    return true
  } catch (_) {
    return false
  }
}

function nativeSourceKey(src) {
  return String(src.id || src.url)
}

function nativeError(message, result, unsupported) {
  const error = new Error(message)
  error.nativeUnsupported = Boolean(unsupported)
  return error
}

/** 原生接口用路径、正文散列和毫秒时间戳签名，登录与回传均需经过这一层。 */
function nativeSignHeaders(src, method, path, json, token, timeoutMs) {
  const basePath = normalizeBaseURL(src).replace(/^https?:\/\/[^/]+/i, '')
  const signPath = (basePath + path).split('?')[0].replace(/\/+/g, '/')
  const body = json === undefined ? '' : JSON.stringify(json)
  const nonce = String(Math.floor(Math.random() * 900000) + 100000)
  const timestamp = Date.now()
  const digest = anikino.crypto.md5(body || '')
  const sign = anikino.crypto.md5([
    NATIVE_SIGN_KEY, signPath, nonce, timestamp, digest, NATIVE_SIGN_SECRET,
  ].join('_'))
  const headers = buildAuthHeaders(token)
  headers['Authx'] = 'nonce=' + nonce + '&timestamp=' + timestamp + '&sign=' + sign
  if (token) headers['Cookie'] = 'mode=relay; token=' + token + '; Trim-MC-token=' + token + '; fnos-token=' + token
  else headers['Cookie'] = 'mode=relay'
  return doRequest(src, method, normalizeBaseURL(src) + path, {
    headers: headers,
    json: json,
    timeoutMs: timeoutMs || 1500,
  })
}

function nativeLogin(src) {
  const username = String((src && src.username) || '').trim()
  const secret = String((src && src.password) || '')
  if (!username || !secret) throw new Error('请填写飞牛账号与密码')
  const result = nativeSignHeaders(src, 'POST', '/api/v2/user/loginByPassword', {
    app_name: 'trimemedia-web',
    username: username,
    password: /^[a-f0-9]{64}$/i.test(secret) ? secret.toLowerCase() : anikino.crypto.sha256(secret),
  }, '', 1500)
  if (result.status === 404) {
    const token = login(src)
    anikino.kv.set('native-token:' + tokenCacheKey(src), token)
    return token
  }
  const code = result.data && result.data.code
  if (result.status >= 400 || (code !== undefined && code !== 0 && code !== 200)) {
    const message = (result.data && (result.data.msg || result.data.message)) || ('HTTP ' + result.status)
    throw new Error('飞牛原生登录失败：' + message)
  }
  const token = extractToken(result)
  if (!token) throw new Error('飞牛原生登录成功但未返回有效 Token')
  anikino.kv.set('native-token:' + tokenCacheKey(src), token)
  return token
}

function nativeToken(src, renew) {
  const key = 'native-token:' + tokenCacheKey(src)
  if (!renew) {
    const cached = anikino.kv.get(key)
    if (cached) return cached
    if (src && src.token) return src.token
    const compat = anikino.kv.get(compatibilitySessionKey(src))
    if (compat && compat !== 'native') {
      try {
        const token = JSON.parse(compat).token
        if (token) return token
      } catch (_) {}
    }
  }
  return nativeLogin(src)
}

/** 原生写接口返回业务错误时不能当作成功，否则宿主会丢弃待重传的进度。 */
function nativeSignedCall(src, method, path, json, allowMissing, timeoutMs) {
  let token = nativeToken(src, false)
  const send = () => nativeSignHeaders(src, method, path, json, token, timeoutMs)
  let result = send()
  if (result.status === 401 || (result.data && (result.data.code === 401 || result.data.code === 10001))) {
    token = nativeToken(src, true)
    result = send()
  }
  const raw = String(result.rawBody || '').trim()
  const valid = raw === '' || validJSON(raw)
  const code = result.data && result.data.code
  const missing = result.status === 404 || result.status === 405
  if (allowMissing && missing) return {}
  if (missing || result.status >= 400 || !valid ||
      (code != null && ![0, 200, 204].includes(Number(code)))) {
    const message = (result.data && (result.data.msg || result.data.message)) || ('HTTP ' + result.status)
    throw nativeError('飞牛原生接口请求失败：' + message, result, missing || !valid)
  }
  return result.data && result.data.data !== undefined ? result.data.data : result.data
}

function compactGuid(value) {
  const text = String(value || '').trim().toLowerCase()
  return /^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.test(text) ? text.replace(/-/g, '') : ''
}

const nativeEpisodeMappings = new Map()

function nativeMappingKey(src, id) {
  return nativeSourceKey(src) + '|' + String(id)
}

function cacheNativeMapping(src, id, value) {
  if (nativeEpisodeMappings.size >= 128) nativeEpisodeMappings.delete(nativeEpisodeMappings.keys().next().value)
  nativeEpisodeMappings.set(nativeMappingKey(src, id), value)
}

function nativeEpisodeCandidates(src, raw) {
  const seasonNumber = Number(raw.ParentIndexNumber)
  const episodeNumber = Number(raw.IndexNumber)
  const seasonGuids = [raw.SeasonId, raw.SeasonGuid].filter(Boolean).map(String)
  let seasons = []
  if (!seasonGuids.length && raw.SeriesId) {
    seasons = extractArray(nativeSignedCall(src, 'GET', '/api/v1/season/list/' + encodeURIComponent(raw.SeriesId), undefined, true))
  }
  for (const guid of seasonGuids) seasons.push({ guid: guid })
  const seen = new Set()
  const episodes = []
  for (const season of seasons) {
    const guid = String(season.guid || season.id || '')
    if (!guid || seen.has(guid)) continue
    seen.add(guid)
    const path = '/api/v1/episode/list/' + encodeURIComponent(guid) + '?guid=' + encodeURIComponent(guid)
    const rows = extractArray(nativeSignedCall(src, 'GET', path, undefined, true))
    for (const row of rows) {
      const sameSeason = !Number.isFinite(seasonNumber) || Number(row.season_number) === seasonNumber
      const sameEpisode = !Number.isFinite(episodeNumber) || Number(row.episode_number) === episodeNumber
      const fileName = raw.Path ? String(raw.Path).split(/[\\/]/).pop() : ''
      const sameFile = fileName && row.file_name && fileName === String(row.file_name)
      if ((sameSeason && sameEpisode) || sameFile) episodes.push(row)
    }
  }
  return episodes
}

function compatibilityNativeTarget(src, episodeID, raw, seriesHint) {
  const cached = nativeEpisodeMappings.get(nativeMappingKey(src, episodeID))
  if (cached) return cached
  const detail = raw || compatibilityDetail(src, episodeID)
  const mediaID = compactGuid(episodeID) ||
    compactGuid((detail.MediaSources || [])[0] && (detail.MediaSources || [])[0].Id) || String(episodeID)
  const infoHint = Object.assign({}, detail)
  if (!infoHint.SeriesId && seriesHint) infoHint.SeriesId = seriesHint
  let lastError
  const candidates = nativeEpisodeCandidates(src, infoHint)
  for (const candidate of candidates) {
    try {
      const info = nativeSignedCall(src, 'POST', '/api/v1/play/info', { item_guid: candidate.guid }, false, 2000)
      if (compactGuid(info && info.media_guid) !== mediaID) continue
      const resolved = Object.assign({}, info, { remoteItemID: String(candidate.guid), mediaID: mediaID })
      cacheNativeMapping(src, episodeID, resolved)
      cacheNativeMedia(src, resolved.remoteItemID, Object.assign({}, info, mediaQuality(raw || detail), { _native: true }))
      return resolved
    } catch (error) {
      lastError = error
    }
  }
  try {
    const info = nativeSignedCall(src, 'POST', '/api/v1/play/info', { item_guid: episodeID }, false, 2000)
    if (info && info.media_guid) {
      const resolved = Object.assign({}, info, { remoteItemID: String(episodeID), mediaID: compactGuid(info.media_guid) || String(episodeID) })
      cacheNativeMapping(src, episodeID, resolved)
      cacheNativeMedia(src, resolved.remoteItemID, Object.assign({}, info, mediaQuality(raw || detail), { _native: true }))
      return resolved
    }
  } catch (error) {
    lastError = error
  }
  if (lastError) throw lastError
  throw new Error('未找到对应原生分集 GUID，已跳过上报')
}

function cacheNativeMedia(src, itemID, media) {
  if (!media) return
  const key = String(src.id || src.url) + '|' + String(itemID)
  if (nativeMediaCache.size >= 128) nativeMediaCache.delete(nativeMediaCache.keys().next().value)
  nativeMediaCache.set(key, media)
}

function cachedNativeMedia(src, itemID) {
  return nativeMediaCache.get(String(src.id || src.url) + '|' + String(itemID))
}

function mediaQuality(raw) {
  const source = raw && (raw.MediaSources || [])[0]
  if (!source) return { resolution: '', bitrate: 0 }
  const video = (source.MediaStreams || []).find(function (stream) { return stream.Type === 'Video' })
  const height = Number(source.Height || (video && video.Height) || 0)
  const resolution = height >= 2160 ? '4k' : height >= 1080 ? '1080' : height >= 720 ? '720' : height >= 480 ? '480' : height ? String(height) : ''
  return { resolution: resolution, bitrate: Number(source.BitRate || (video && video.BitRate) || 0) }
}

function nativePrepareMedia(src, itemID, raw) {
  const sourceKey = nativeSourceKey(src)
  if (nativeUnsupportedSources.has(sourceKey)) {
    throw nativeError('飞牛原生接口不可用', null, true)
  }
  let media = cachedNativeMedia(src, itemID)
  if (!media || !media._native) {
    media = nativeSignedCall(src, 'POST', '/api/v1/play/info', { item_guid: itemID }, false, 2000)
    if (!media || !media.media_guid) throw nativeError('飞牛原生 play/info 未返回 media_guid', null, false)
    media = Object.assign({}, media, mediaQuality(raw), { _native: true })
    cacheNativeMedia(src, itemID, media)
  } else if (raw) {
    media = Object.assign({}, media, mediaQuality(raw))
    cacheNativeMedia(src, itemID, media)
  }
  return media
}

function nativePlaybackRecord(src, itemID, positionSec, durationSec, completed) {
  if (completed) return nativeSetPlayed(src, itemID, true)
  let media
  try {
    media = nativePrepareMedia(src, itemID)
  } catch (error) {
    if (error.nativeUnsupported) nativeUnsupportedSources.add(nativeSourceKey(src))
    throw error
  }
  const mediaGuid = media.media_guid
  const basePath = normalizeBaseURL(src).replace(/^https?:\/\/[^/]+/i, '')
  const payload = {
    item_guid: itemID,
    media_guid: mediaGuid,
    video_guid: media.video_guid || '',
    audio_guid: media.audio_guid || '',
    subtitle_guid: media.subtitle_guid || '_no_display_',
    resolution: media.resolution || '',
    bitrate: Number(media.bitrate || 0),
    audio_encoder: '',
    video_encoder: '',
    req_id: '',
    channels: 0,
    last_episode_media_guid: '',
    play_link: basePath + '/api/v1/media/range/' + encodeURIComponent(mediaGuid),
    start_timestamp: 0,
    forced_sdr: 0,
    without_stream: false,
    ts: Math.max(0, Math.floor(Number(positionSec || 0))),
    duration: Math.max(0, Math.floor(Number(durationSec || 0))),
  }
  return nativeSignedCall(src, 'POST', '/api/v1/play/record', payload)
}

function nativeSetPlayed(src, itemID, played) {
  return nativeSignedCall(src, played ? 'POST' : 'DELETE', '/api/v1/item/watched', {
    item_guid: itemID,
    lan: 'zh-CN',
  })
}

function nativePlaybackBookmark(src, itemID) {
  const data = nativeSignedCall(src, 'GET', '/api/v1/play/list', undefined, true)
  const rows = extractArray(data)
  const record = rows.find(function (row) {
    return String(row.episode_guid || row.guid || '') === String(itemID)
  })
  if (!record) return null
  const updatedAt = playbackRecordTime(record)
  if (!updatedAt) return null
  return {
    positionSec: Number(record.ts || record.position || 0) || 0,
    played: Boolean(record.watched || record.is_watched),
    updatedAt: updatedAt,
  }
}

function nativeReadState(src, itemID) {
  const listed = nativePlaybackBookmark(src, itemID)
  if (listed) return { positionSec: listed.positionSec, played: listed.played }
  try {
    const item = nativeSignedCall(src, 'GET', '/api/v1/item/' + encodeURIComponent(itemID), undefined, true)
    if (item && typeof item === 'object' && ('ts' in item || 'watched' in item || 'is_watched' in item)) {
      return {
        positionSec: Number(item.ts || 0) || 0,
        played: Boolean(item.watched || item.is_watched),
      }
    }
  } catch (_) {}
  return null
}

function nativeVerifyPlayback(src, itemID, positionSec, completed) {
  const expected = Number(positionSec || 0)
  let state = null
  try {
    state = nativeReadState(src, itemID)
  } catch (_) {}
  const actual = state ? state.positionSec : NaN
  const played = Boolean(state && state.played)
  const match = Boolean(state) && (completed ? played :
    Math.abs(actual - expected) <= 2 && (expected === 0 || actual > 0))
  return match
}

/**
 * 获取可用 Token：优先使用插件最近登录取得的 Token，再回退到源配置。
 * @param {object} src 播放源配置
 * @param {boolean} forceRefresh 是否强制重新登录
 * @returns {string}
 */
function ensureToken(src, forceRefresh) {
  if (!forceRefresh) {
    const cached = anikino.kv.get(tokenCacheKey(src))
    if (cached) return cached
    if (src && src.token) return src.token
  }
  return login(src)
}

/** 判断原生接口是否拒绝请求签名，区别于普通业务错误。 */
function isInvalidSignature(res) {
  const message = res.data && (res.data.msg || res.data.message)
  return String(message || '').trim().toLowerCase() === 'invalid sign'
}

/**
 * 发起带鉴权的飞牛 API 请求；会话校验失败时使用账号密码重新登录一次。
 * @param {object} src 播放源配置
 * @param {string} method HTTP 方法
 * @param {string} path 接口路径
 * @param {object} [opts] 请求参数；allowMissing 允许不存在的可选接口返回 undefined
 * @param {string} [fallbackPath] 主接口返回 HTTP 404 时使用的兼容路径
 * @returns {any} 解包后的 data 字段或完整响应对象
 */
function authedRequest(src, method, path, opts, fallbackPath) {
  let token = ensureToken(src, false)
  const request = () => {
    const requestOpts = Object.assign({}, opts, { token: token })
    const res = doRequest(src, method, path, requestOpts)
    if (res.status !== 404 || !fallbackPath) return res
    // 仅在接口不存在时回退，保留服务端返回的鉴权错误。
    path = fallbackPath
    fallbackPath = ''
    return doRequest(src, method, path, requestOpts)
  }
  let res = request()
  if (res.status === 401 || (res.data && (res.data.code === 401 || res.data.code === 10001)) ||
      isInvalidSignature(res)) {
    token = ensureToken(src, true)
    res = request()
  }
  // 重新登录后仍被拒绝，提示用户使用飞牛影视的官方第三方接口。
  if (isInvalidSignature(res)) {
    throw new Error('飞牛已登录，但原生影视接口拒绝读取（invalid sign）。请填写飞牛影视第三方兼容服务地址，默认端口为 8005。')
  }
  if (res.status === 404 && opts && opts.allowMissing) return undefined
  if (res.status >= 400) {
    const msg = (res.data && (res.data.msg || res.data.message)) || ('HTTP ' + res.status)
    anikino.http.failStatus(res.status, '飞牛接口请求失败：' + msg)
  }
  if (res.data && res.data.code !== undefined && res.data.code !== 0 && res.data.code !== 200) {
    throw new Error('飞牛接口返回错误：' + (res.data.msg || res.data.message || res.data.code))
  }
  return res.data && res.data.data !== undefined ? res.data.data : res.data
}

/** 连接测试、作品计数和首页共用当前用户的媒体库列表。 */
function listMediaDatabases(src) {
  return extractArray(authedRequest(src, 'GET', ENDPOINTS.mediaDbList, undefined, ENDPOINTS.legacyMdbList))
}

/**
 * 将飞牛图片路径转为本机图片代理 URL（自动附带鉴权头并启用磁盘缓存）。
 * @param {object} src 播放源配置
 * @param {string} imgPath 飞牛返回的图片相对路径或完整 URL
 * @returns {string}
 */
function buildImageURL(src, imgPath) {
  if (!imgPath) return ''
  let raw = String(imgPath).trim()
  if (!raw) return ''
  if (raw.indexOf('http://') !== 0 && raw.indexOf('https://') !== 0) {
    const base = normalizeBaseURL(src)
    if (raw.indexOf('/api/') === 0) {
      raw = base + raw
    } else {
      raw = base + ENDPOINTS.image + raw
    }
  }
  if (src && src.id) {
    return anikino.imageProxyUrl(src.id, raw)
  }
  return raw
}

/**
 * 将飞牛媒体类型字段统一映射为 AniKino 标准枚举（movie | series）。
 * @param {string|number} rawType 飞牛原始类型值
 * @returns {'movie'|'series'}
 */
function mapMediaType(rawType) {
  const t = String(rawType || '').toLowerCase()
  if (t === 'movie' || t === 'film' || t === '1') return 'movie'
  return 'series'
}

/**
 * 从年份数字或日期字符串（如 "2023-09-29"）中提取四位年份。
 * @param {string|number} raw 原始年份或日期
 * @returns {number}
 */
function parseYear(raw) {
  if (!raw) return 0
  if (typeof raw === 'number') return raw > 1000 ? raw : 0
  const m = String(raw).match(/\d{4}/)
  return m ? parseInt(m[0], 10) : 0
}

/**
 * 将飞牛原始作品对象转换为 AniKino 标准 MediaItem 结构。
 * @param {object} src 播放源配置
 * @param {object} raw 飞牛作品对象
 * @param {string} libraryId 所属媒体库 ID
 * @returns {object}
 */
function mapMediaItem(src, raw, libraryId) {
  raw = raw || {}
  const id = String(raw.guid || raw.id || '')
  const poster = buildImageURL(src, raw.poster || raw.poster_path || raw.thumb || '')
  const backdrop = buildImageURL(src, raw.backdrop || raw.backdrop_path || raw.fanart || '')
  const rating = Number(raw.vote_average || raw.rating || 0) || 0
  return {
    id: id,
    sourceId: src.id || '',
    sourceType: src.type || 'fnos',
    libraryId: String(libraryId || raw.ancestor_guid || raw.mdb_guid || ''),
    mediaType: mapMediaType(raw.type || raw.media_type),
    title: String(raw.title || raw.name || '未命名作品'),
    originalTitle: String(raw.original_title || raw.original_name || ''),
    plot: String(raw.overview || raw.plot || raw.summary || ''),
    rating: rating,
    // 飞牛作品的 GUID 是站内标识，外部 ID 使用独立字段。
    tmdbId: Number(raw.tmdb_id || raw.tmdbid) || 0,
    bangumiId: Number(raw.bangumi_id || raw.bgm_id) || 0,
    year: parseYear(raw.year || raw.release_date || raw.first_air_date),
    premiered: String(raw.release_date || raw.first_air_date || ''),
    runtime: Number(raw.runtime || 0) || 0,
    genres: Array.isArray(raw.genres) ? raw.genres.map(String) : [],
    posterUrl: poster,
    backdropUrl: backdrop,
    backdropUrls: backdrop ? [backdrop] : [],
    totalEpisodes: Number(raw.number_of_episodes || raw.episode_count || 0) || 0,
    episodeCount: Number(raw.local_number_of_episodes || raw.number_of_episodes || 0) || 0,
    played: Boolean(raw.watched || raw.is_watched),
    updatedAt: Number(raw.update_time || raw.updated_at || 0) || 0,
    dateAdded: Number(raw.create_time || raw.created_at || 0) || 0,
  }
}

/**
 * 将飞牛单集（或电影正片）对象转换为 AniKino 标准 EpisodeItem 结构。
 * @param {object} src 播放源配置
 * @param {string} itemId 所属作品 ID
 * @param {object} raw 飞牛单集对象
 * @param {number} fallbackSeason 缺省季号
 * @returns {object}
 */
function mapEpisode(src, itemId, raw, fallbackSeason) {
  raw = raw || {}
  const epGuid = String(raw.guid || raw.id || '')
  const season = Number(raw.season_number != null ? raw.season_number : (fallbackSeason || 1)) || 1
  const episode = Number(raw.episode_number != null ? raw.episode_number : 1) || 1
  const dur = Number(raw.duration || raw.runtime_sec || 0) || 0
  const pos = Number(raw.ts || raw.position || raw.watched_ts || 0) || 0
  const fileName = String(raw.file_name || raw.filename || raw.title || '')
  return {
    id: epGuid,
    itemId: itemId,
    season: season,
    seasonTitle: String(raw.season_title || ('第 ' + season + ' 季')),
    episode: episode,
    episodeTitle: String(raw.title || raw.name || ('第 ' + episode + ' 集')),
    overview: String(raw.overview || ''),
    aired: String(raw.air_date || ''),
    filePath: String(raw.path || raw.file_path || ''),
    fileName: fileName,
    fileSize: Number(raw.size || raw.file_size || 0) || 0,
    thumbUrl: buildImageURL(src, raw.still_path || raw.poster || raw.thumb || ''),
    streamUrl: '', // 播放与下载前由 resolveStream 按需解析实时直链
    videoResolution: String(raw.resolution || ''),
    videoCodec: String(raw.video_codec || ''),
    videoRange: String(raw.video_range || ''),
    bitrate: Number(raw.bitrate || 0) || 0,
    played: Boolean(raw.watched || raw.is_watched),
    positionSec: pos,
    durationSec: dur,
  }
}

/**
 * 兼容不同接口返回的列表包裹格式（直接数组、data.list、data.items、data.rows）。
 * @param {any} data 接口返回数据
 * @returns {Array<object>}
 */
function extractArray(data) {
  if (Array.isArray(data)) return data
  if (data && Array.isArray(data.list)) return data.list
  if (data && Array.isArray(data.items)) return data.items
  if (data && Array.isArray(data.rows)) return data.rows
  return []
}

// ==================== 导出标准 AniKino 媒体源插件钩子 ====================

/**
 * 登录后验证首页用到的媒体库与首个作品页，避免单凭拿到 Token 就报告成功。
 */
function testConnection(src) {
  login(src)
  const libraries = listMediaDatabases(src)
  const first = libraries.find(lib => lib && (lib.guid || lib.id))
  if (first) listHomeShelfItems(src, String(first.guid || first.id), 1)
  return Object.assign({}, src, {
    token: ensureToken(src, false),
    online: true,
  })
}

/**
 * 快速判断当前播放源是否具备可用地址与登录凭据。
 */
function isOnline(src) {
  return Boolean(src && src.url && (src.token || anikino.kv.get(tokenCacheKey(src))))
}

/**
 * 优先读取专用计数接口，旧固件从媒体库列表累加。
 */
function countItems(src) {
  const counts = authedRequest(src, 'GET', ENDPOINTS.mediaDbSum, { allowMissing: true })
  if (counts && typeof counts === 'object' && !Array.isArray(counts)) {
    // 接口按类别返回计数。若同时给出总数，直接采用总数避免重复计算。
    if (typeof counts.total === 'number') return counts.total
    return Object.keys(counts).reduce(function (total, key) {
      return typeof counts[key] === 'number' ? total + counts[key] : total
    }, 0)
  }
  const libs = listMediaDatabases(src)
  let total = 0
  for (let i = 0; i < libs.length; i++) {
    total += Number(libs[i].count || libs[i].total || 0) || 0
  }
  return total
}

/** 读取首页书架的第一页，连接测试也使用相同的请求参数。 */
function listHomeShelfItems(src, libId, pageSize) {
  return authedRequest(src, 'POST', ENDPOINTS.itemList, {
    json: {
      ancestor_guid: libId,
      page: 1,
      page_size: pageSize,
      sort_column: 'create_time',
      sort_type: 'DESC',
    },
  })
}

/**
 * 拉取首页分类书架（每个飞牛媒体库映射为一个书架，展示最新入库的前 24 部作品）。
 */
function listHomeShelves(src) {
  const libs = listMediaDatabases(src)
  const shelves = []
  for (let i = 0; i < libs.length; i++) {
    const lib = libs[i]
    const libId = String(lib.guid || lib.id || '')
    if (!libId) continue
    const itemsData = listHomeShelfItems(src, libId, 24)
    const rawItems = extractArray(itemsData)
    shelves.push({
      id: libId,
      sourceId: src.id || '',
      title: String(lib.name || lib.title || '影视库'),
      kind: 'library',
      totalCount: Number((itemsData && itemsData.total) || lib.count) || 0,
      items: rawItems.map(function (it) {
        return mapMediaItem(src, it, libId)
      }),
    })
  }
  return shelves
}

/**
 * 按服务端的加入日期顺序读取 50 条作品。支持从任意标准分页位置读取。
 */
function listShelfItemsPage(src, shelfID, ascending, start) {
  const limit = 50
  const data = authedRequest(src, 'POST', ENDPOINTS.itemList, {
    json: {
      ancestor_guid: shelfID,
      page: Math.floor(start / limit) + 1,
      page_size: limit,
      sort_column: 'create_time',
      sort_type: ascending ? 'ASC' : 'DESC',
    },
  })
  const raw = extractArray(data)
  const total = Number(data && data.total) || 0
  const end = start + raw.length
  const hasNext = raw.length > 0 && (total > 0 ? end < total : raw.length === limit)
  return {
    items: raw.map(function (it) { return mapMediaItem(src, it, shelfID) }),
    total: total,
    start: start,
    nextStart: hasNext ? end : 0,
  }
}

const readFilteredShelfPage = anikino.createFilteredShelfPager()

/** 飞牛全局搜索没有媒体库范围，库内按原始作品页增量过滤。 */
function queryShelfPage(src, shelfID, ascending, start, filter, session) {
  const keyword = String((filter && filter.keyword) || '').trim().toLowerCase()
  if (!keyword) return listShelfItemsPage(src, shelfID, ascending, start)
  const key = JSON.stringify([session || "", src.id, src.activeLineId, src.url, shelfID, ascending, keyword])
  return readFilteredShelfPage(key, start, 0, function (offset) {
    const page = listShelfItemsPage(src, shelfID, ascending, offset)
    return { items: page.items, next: page.nextStart || null }
  }, function (item) {
    const matches = String(item.title || '').toLowerCase().includes(keyword) ||
      String(item.originalTitle || '').toLowerCase().includes(keyword)
    return matches ? item : null
  }, '当前媒体库待筛选作品较多，请继续读取下一批')
}

/**
 * 调用飞牛全库关键字搜索接口。
 */
function searchItems(src, keyword, limit) {
  const size = limit > 0 ? limit : 0
  const query = encodeURIComponent(keyword || '')
  const legacyPath = ENDPOINTS.legacySearch + '?keyword=' + query + (size ? '&limit=' + size : '')
  // 新接口只接收 q，宿主要求的结果上限在本地应用。
  const data = authedRequest(src, 'GET', ENDPOINTS.search + '?q=' + query, undefined, legacyPath)
  const rows = extractArray(data)
  return (size ? rows.slice(0, size) : rows).map(function (it) {
    return mapMediaItem(src, it, '')
  })
}

/** 读取作品元数据，不请求全部分集。 */
function getWorkSummary(src, itemID) {
  const row = authedRequest(src, 'GET', ENDPOINTS.itemDetail + '/' + encodeURIComponent(itemID))
  return mapMediaItem(src, row, '')
}

/**
 * 获取作品详情页完整数据：电影包装为单条正片，剧集按季递归拉取全部分集，并推导续播定位点。
 */
function getPlayDetail(src, itemID) {
  const info = authedRequest(src, 'GET', ENDPOINTS.itemDetail + '/' + encodeURIComponent(itemID))
  const item = mapMediaItem(src, info, '')
  const episodes = []

  if (item.mediaType === 'movie') {
    episodes.push(mapEpisode(src, item.id, Object.assign({}, info, { episode_number: 1, season_number: 1 }), 1))
  } else {
    const seasonsData = authedRequest(src, 'GET', ENDPOINTS.seasonList + '/' + encodeURIComponent(itemID))
    const seasons = extractArray(seasonsData)
    if (seasons.length > 0) {
      for (let i = 0; i < seasons.length; i++) {
        const s = seasons[i]
        const sGuid = String(s.guid || s.id || '')
        const sNum = Number(s.season_number != null ? s.season_number : (i + 1)) || 1
        if (!sGuid) continue
        const epData = authedRequest(src, 'GET', ENDPOINTS.episodeList + '/' + encodeURIComponent(sGuid))
        const epArr = extractArray(epData)
        for (let j = 0; j < epArr.length; j++) {
          episodes.push(mapEpisode(src, item.id, epArr[j], sNum))
        }
      }
    } else {
      // 部分单季番剧/短剧无独立分季节点时，直接按作品 GUID 拉取分集
      const epData = authedRequest(src, 'GET', ENDPOINTS.episodeList + '/' + encodeURIComponent(itemID))
      const epArr = extractArray(epData)
      for (let j = 0; j < epArr.length; j++) {
        episodes.push(mapEpisode(src, item.id, epArr[j], 1))
      }
    }
  }

  // 优先定位到最近一集未看完且有播放进度的分集，否则回退到第一集
  let lastEpisodeId = ''
  let lastPosition = 0
  for (let i = 0; i < episodes.length; i++) {
    if (!episodes[i].played && episodes[i].positionSec > 5) {
      lastEpisodeId = episodes[i].id
      lastPosition = episodes[i].positionSec
      break
    }
  }
  if (!lastEpisodeId && episodes.length > 0) {
    lastEpisodeId = episodes[0].id
  }

  return {
    item: item,
    episodes: episodes,
    lastEpisodeId: lastEpisodeId,
    lastPosition: lastPosition,
    isAdmin: false,
  }
}

/** 将带应用前缀或相对应用根路径的播放资源地址转换为完整 URL。 */
function resolveMediaURL(base, path) {
  if (/^https?:\/\//i.test(path)) return path
  const appPath = base.replace(/^https?:\/\/[^/]+/i, '')
  if (appPath && path.startsWith(appPath + '/')) return base.slice(0, -appPath.length) + path
  return base + (path.startsWith('/') ? '' : '/') + path
}

/** 查询原画媒体的外挂字幕等流信息，兼容未提供此接口的旧固件。 */
function getMediaStreams(src, mediaGuid) {
  return authedRequest(src, 'POST', ENDPOINTS.stream, {
    allowMissing: true,
    json: {
      media_guid: mediaGuid,
      level: 1,
      header: { 'User-Agent': ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'] },
      ip: anikino.crypto.md5(String(src.username || 'video').trim()),
      nonce: String(Math.floor(100000 + Math.random() * 900000)),
    },
  })
}

/** 为起播和离线下载解析原画地址、请求头和可下载的外挂字幕。 */
function resolveStream(src, itemID, episodeID) {
  const targetGuid = episodeID || itemID
  const playInfo = authedRequest(src, 'POST', ENDPOINTS.playInfo, {
    json: {
      item_guid: targetGuid,
    },
  }) || {}
  const base = normalizeBaseURL(src)
  const explicitURL = playInfo.direct_url || playInfo.stream_url
  const mediaGuid = playInfo.media_guid
  const streamURL = explicitURL || (mediaGuid
    ? ENDPOINTS.mediaRange + '/' + encodeURIComponent(mediaGuid)
    : ENDPOINTS.directVideo + '/' + encodeURIComponent(targetGuid))
  const streams = !explicitURL && mediaGuid ? getMediaStreams(src, mediaGuid) : undefined
  if (mediaGuid) {
    const video = streams && streams.video_stream
    cacheNativeMedia(src, targetGuid, Object.assign({}, playInfo, {
      _native: true,
      resolution: video ? String(video.height >= 2160 ? '4k' : video.height >= 1080 ? '1080' : video.height >= 720 ? '720' : video.height || '') : '',
      bitrate: Number(video && video.bps || 0),
    }))
  }

  const subtitles = []
  const rawSubs = (streams && streams.subtitle_streams) || playInfo.subtitles || playInfo.subtitle_streams || []
  if (Array.isArray(rawSubs)) {
    for (let i = 0; i < rawSubs.length; i++) {
      const sub = rawSubs[i]
      if (!sub) continue
      // 新接口只给外挂字幕的 GUID，内嵌轨随原画交给播放器识别。
      const subPath = sub.url || sub.download_url ||
        (Number(sub.is_external) === 1 && sub.guid ? ENDPOINTS.subtitleDownload + '/' + encodeURIComponent(sub.guid) : '')
      if (!subPath) continue
      subtitles.push({
        title: String(sub.title || sub.lang || ('字幕 ' + (i + 1))),
        language: String(sub.lang || sub.language || ''),
        format: String(sub.format || sub.codec_name || sub.codec || 'srt'),
        url: resolveMediaURL(base, String(subPath)),
      })
    }
  }

  return {
    url: resolveMediaURL(base, String(streamURL)),
    headers: buildAuthHeaders(ensureToken(src, false)),
    subtitles: subtitles,
  }
}

/**
 * 为本机图片代理提供回源鉴权请求头，确保需登录才能拉取的飞牛海报正常加载。
 */
function getImageHeaders(src) {
  const token = ensureToken(src, false)
  return buildAuthHeaders(token)
}

/**
 * 拉取飞牛「继续观看 / 最近播放」列表。
 */
function listContinueWatching(src, limit) {
  const data = authedRequest(src, 'GET', ENDPOINTS.playList)
  const arr = extractArray(data)
  const maxN = limit > 0 ? limit : 24
  const out = []
  for (let i = 0; i < arr.length && out.length < maxN; i++) {
    const r = arr[i]
    const pos = Number(r.ts || r.position || 0) || 0
    const dur = Number(r.duration || 0) || 0
    const pct = dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 0
    const item = mapMediaItem(src, r, '')
    out.push({
      historyId: 'remote:' + (src.id || '') + ':' + (r.guid || item.id),
      item: item,
      episodeId: String(r.episode_guid || r.guid || ''),
      season: Number(r.season_number || 0) || 0,
      episode: Number(r.episode_number || 0) || 0,
      episodeTitle: String(r.episode_title || r.title || ''),
      positionSec: pos,
      durationSec: dur,
      progressPct: pct,
      completed: Boolean(r.watched || pct >= 90),
      updatedAt: playbackRecordTime(r),
    })
  }
  return out
}

// 飞牛最近播放接口没有确认可用的媒体库筛选参数。复用短时记录快照，逐批筛选。
const resumeSnapshots = new Map()
/** 按原始续播快照分页，只对本批候选补查媒体库归属，并保留原始页偏移。 */
function listShelfResumePage(src, shelfID, keyword, start) {
  const size = 50
  const key = JSON.stringify([src.id, src.url, src.activeLineId])
  let snapshot = resumeSnapshots.get(key)
  if (!snapshot || (start === 0 && snapshot.expiresAt <= Date.now())) {
    if (!snapshot && resumeSnapshots.size >= 8) resumeSnapshots.delete(resumeSnapshots.keys().next().value)
    const data = authedRequest(src, 'GET', ENDPOINTS.playList)
    const seen = new Set()
    const records = extractArray(data).slice().sort((a, b) => playbackRecordTime(b) - playbackRecordTime(a))
    const raw = records.filter(record => {
      const id = String(record.guid || record.id || '')
      if (!id || seen.has(id)) return false
      seen.add(id)
      const position = Number(record.ts || record.position || 0)
      const duration = Number(record.duration || 0)
      return !record.watched && position > 0 && (duration <= 0 || position < duration * 0.9)
    })
    snapshot = { raw: raw, libraryIds: new Map(), expiresAt: Date.now() + 30000 }
    resumeSnapshots.set(key, snapshot)
  }
  const normalized = String(keyword || '').toLowerCase()
  const items = []
  for (const raw of snapshot.raw.slice(start, start + size)) {
    const item = mapMediaItem(src, raw, '')
    const names = [item.title, item.originalTitle].map(name => String(name || '').toLowerCase())
    if (!names.some(name => name.includes(normalized))) continue
    if (!item.libraryId) {
      // 只补查本批中缺少归属的候选，复用该记录的归属。
      if (!snapshot.libraryIds.has(item.id)) {
        const summary = getWorkSummary(src, item.id)
        snapshot.libraryIds.set(item.id, summary.libraryId)
      }
      item.libraryId = snapshot.libraryIds.get(item.id)
    }
    if (item.libraryId === String(shelfID)) items.push(item)
  }
  return { items: items, start: start, total: 0, nextStart: start + size < snapshot.raw.length ? start + size : 0 }
}

/** 将飞牛播放记录中的秒、毫秒或日期字符串转换为真实的服务端时间。 */
function playbackRecordTime(record) {
  const rawTime = record.update_time || record.updated_at
  const numeric = Number(rawTime)
  return numeric > 0
    ? Math.floor(numeric < 10000000000 ? numeric * 1000 : numeric)
    : Date.parse(rawTime || '') || 0
}

/**
 * 读取单集记录用于比对，保留没有真实服务器时间的记录供本机续播。
 */
function getPlaybackBookmark(src, _itemID, epID) {
  try {
    const native = nativePlaybackBookmark(src, epID)
    if (native) return native
  } catch (_) {
    // 旧版接口没有签名播放列表时仍可使用既有查询。
  }
  const rows = extractArray(authedRequest(src, 'GET', ENDPOINTS.playList))
  const record = rows.find(function (row) { return String(row.episode_guid || row.guid || '') === epID })
  if (!record) return null
  const updatedAt = playbackRecordTime(record)
  if (!updatedAt) return null
  return {
    positionSec: Number(record.ts || record.position || 0) || 0,
    played: Boolean(record.watched),
    updatedAt: updatedAt,
  }
}

/**
 * 向飞牛服务端周期上报播放进度。
 */
function reportProgress(src, epID, posSec, durSec, completed) {
  nativePlaybackRecord(src, epID, posSec, durSec, completed)
}

/**
 * 退出播放时向飞牛服务端上报最终播放进度与完成态。
 */
function reportStopped(src, epID, posSec, durSec, completed) {
  nativePlaybackRecord(src, epID, posSec, durSec, completed)
  if (!nativeVerifyPlayback(src, epID, posSec, completed)) {
    throw new Error('飞牛原生记录回读不一致')
  }
}

/**
 * 手动标记整部作品或单集为已看 / 未看。
 */
function setPlayed(src, itemID, episodeID, played) {
  const target = episodeID || itemID
  nativeSetPlayed(src, target, played)
}

const nativeAPI = {
  testConnection: testConnection,
  isOnline: isOnline,
  countItems: countItems,
  listHomeShelves: listHomeShelves,
  listShelfItemsPage: listShelfItemsPage,
  queryShelfPage: queryShelfPage,
  searchItems: searchItems,
  getPlayDetail: getPlayDetail,
  getWorkSummary: getWorkSummary,
  resolveStream: resolveStream,
  getImageHeaders: getImageHeaders,
  listContinueWatching: listContinueWatching,
  listShelfResumePage: listShelfResumePage,
  listWatchHistory: listContinueWatching,
  getPlaybackBookmark: getPlaybackBookmark,
  reportProgress: reportProgress,
  reportStopped: reportStopped,
  setPlayed: setPlayed,
}

// 兼容 API 挂在影视服务根路径；旧配置中的 /v 是原生 API 的应用入口。
function compatibilityBase(src) {
  return String(src.url || '').trim().replace(/\/+$/, '').replace(/\/v$/i, '')
}

/** 兼容会话按服务器地址和用户隔离，避免混用原生 Token。 */
function compatibilitySessionKey(src) {
  return 'compat:' + anikino.crypto.md5(compatibilityBase(src) + '|' + String(src.username || '').trim())
}

/** 登录、普通查询和 Range 拉流均使用飞牛要求的 Emby 鉴权头。 */
function compatibilityHeaders(token) {
  let auth = 'Emby Client="AniKino", Device="Desktop", DeviceId="anikino-desktop", Version="1.0.4"'
  if (token) auth += ', Token="' + token + '"'
  const headers = { 'X-Emby-Authorization': auth }
  if (token) headers['X-Emby-Token'] = token
  return headers
}

/** 用同一个插件 HTTP 桥访问兼容 API 的根路径。 */
function compatibilityRequest(src, method, path, token, body, timeoutMs) {
  return doRequest(src, method, compatibilityBase(src) + path, { headers: compatibilityHeaders(token), json: body, timeoutMs: timeoutMs })
}

/** 测试或首次连接时优先登录兼容接口；只有该路由不存在时才保留旧版原生接口。 */
function compatibilitySession(src, renew) {
  const key = compatibilitySessionKey(src)
  const cached = !renew && anikino.kv.get(key)
  if (cached) return cached === 'native' ? null : JSON.parse(cached)

  const result = compatibilityRequest(src, 'POST', '/Users/AuthenticateByName', '', {
    Username: String(src.username || '').trim(),
    Pw: String(src.password || ''),
  })
  if (result.status === 404) {
    anikino.kv.set(key, 'native')
    return null
  }
  if (result.status >= 400) anikino.http.failStatus(result.status, '飞牛兼容接口登录失败（HTTP ' + result.status + '）')
  const data = result.data || {}
  if (!data.AccessToken || !data.User || !data.User.Id) throw new Error('飞牛兼容接口未返回有效会话')
  const session = { token: data.AccessToken, userId: data.User.Id }
  anikino.kv.set(key, JSON.stringify(session))
  return session
}

/** 刷新一次过期会话。调用方可将不可用的可选读取端点视为空结果。 */
function compatibilityCall(src, path, method, body, optional, timeoutMs) {
  let session = compatibilitySession(src, false)
  let result = compatibilityRequest(src, method || 'GET', path, session.token, body, timeoutMs)
  if (result.status === 401) {
    session = compatibilitySession(src, true)
    if (!session) throw new Error('飞牛兼容接口已不可用，请重新测试连接')
    result = compatibilityRequest(src, method || 'GET', path, session.token, body, timeoutMs)
  }
  if (optional && (result.status === 404 || result.status === 405)) return {}
  if (result.status >= 400) anikino.http.failStatus(result.status, '飞牛兼容接口请求失败（HTTP ' + result.status + '）')
  return result.data || {}
}

/** 构造兼容接口的查询参数，保留逗号分隔的字段列表。 */
function compatibilityQuery(path, params) {
  return path + '?' + Object.keys(params).map(function (key) {
    return key + '=' + encodeURIComponent(params[key]).replace(/%2C/g, ',')
  }).join('&')
}

/** 兼容接口使用用户范围内的媒体库和作品路由。 */
function compatibilityUserPath(src) {
  return '/Users/' + encodeURIComponent(compatibilitySession(src, false).userId)
}

/** 读取兼容接口返回的条目集合。 */
function compatibilityItems(data) {
  return Array.isArray(data.Items) ? data.Items : Array.isArray(data) ? data : []
}

/** 将兼容接口的作品字段和图片地址映射到播放源模型。 */
function compatibilityItem(src, raw, libraryID) {
  const itemPath = compatibilityBase(src) + '/Items/' + encodeURIComponent(raw.Id)
  const tags = raw.ImageTags || {}
  const user = raw.UserData || {}
  // 飞牛兼容接口按 tag 定位图片。仅有作品 ID 和图片类型时，封面会返回 404。
  const poster = tags.Primary ? compatibilityQuery(itemPath + '/Images/Primary', { tag: tags.Primary }) : ''
  const backdropTag = (raw.BackdropImageTags || [])[0] || tags.Backdrop
  // 作品时长按整数分钟传给宿主，每分钟 6 亿 ticks。分集时长与续播位置仍使用秒。
  const ticks = Number(raw.RunTimeTicks)
  return mapMediaItem(src, {
    guid: raw.Id, title: raw.Name, type: raw.Type, original_title: raw.OriginalTitle,
    overview: raw.Overview, vote_average: raw.CommunityRating, year: raw.ProductionYear, release_date: raw.PremiereDate,
    runtime: Number.isFinite(ticks) && ticks > 0 ? Math.round(ticks / 600000000) : 0,
    genres: raw.Genres, tmdb_id: raw.ProviderIds && raw.ProviderIds.Tmdb,
    poster: poster,
    // 飞牛的兼容入口通过 tag 定位背景图，不接受 /Backdrop/0 路径。
    backdrop: backdropTag ? compatibilityQuery(itemPath + '/Images/Backdrop', { tag: backdropTag }) : '',
    number_of_episodes: raw.RecursiveItemCount, local_number_of_episodes: raw.ChildCount,
    watched: user.Played, create_time: Date.parse(raw.DateCreated || '') || 0,
  }, libraryID)
}

/** 使用已实测的用户作品路由读取分页或搜索结果。 */
function compatibilityBrowse(src, params) {
  return compatibilityCall(src, compatibilityQuery(compatibilityUserPath(src) + '/Items', Object.assign({
    IncludeItemTypes: 'Series,Movie', Recursive: true,
    Fields: 'Overview,Genres,ProductionYear,PremiereDate,RunTimeTicks,CommunityRating,CriticRating,OfficialRating,DateCreated,DateLastMediaAdded,People,OriginalTitle,RecursiveItemCount,UserData,ProviderIds',
  }, params)))
}

/** 兼容接口按条目偏移分页，提供宿主的书架游标。 */
function compatibilityShelfPage(src, shelfID, ascending, start, filter, size) {
  const limit = size || 50
  const params = { ParentId: shelfID, SortBy: 'DateLastContentAdded,DateCreated,SortName', SortOrder: ascending ? 'Ascending' : 'Descending', Limit: limit }
  if (start > 0) params.StartIndex = start
  if (filter && filter.keyword) params.SearchTerm = filter.keyword
  const data = compatibilityBrowse(src, params)
  // 部分飞牛实例的普通作品路由会返回空列表，但最近添加接口有实际作品。
  if (!ascending && !params.SearchTerm && !compatibilityItems(data).length) {
    const items = compatibilityLatest(src, shelfID, limit, start)
    const count = compatibilityCountEntry(src, shelfID)
    const end = start + items.length
    return { items: items, start: start, total: count ? count.ids.size : 0, nextStart: items.length === limit && (!count || !count.complete || end < count.ids.size) ? end : 0 }
  }
  const items = compatibilityItems(data).map(function (item) { return compatibilityItem(src, item, shelfID) })
  const total = Number(data.TotalRecordCount) || 0
  const end = start + items.length
  return { items: items, start: start, total: total, nextStart: items.length && (total ? end < total : items.length === limit) ? end : 0 }
}

/** 飞牛的兼容书架读取真实作品页，并支持 StartIndex。 */
function compatibilityLatestRows(src, shelfID, limit, start, fields, timeoutMs) {
  const params = {
    ParentId: shelfID, GroupItems: true, IncludeItemTypes: 'Series,Movie',
    Fields: fields, Limit: limit,
  }
  if (start > 0) params.StartIndex = start
  const data = compatibilityCall(src, compatibilityQuery(compatibilityUserPath(src) + '/Items/Latest', params), 'GET', undefined, false, timeoutMs)
  return compatibilityItems(data)
}

/** 首页使用飞牛实际提供数据的最近添加书架。 */
function compatibilityLatest(src, shelfID, limit, start) {
  const fields = 'Overview,Genres,ProductionYear,PremiereDate,RunTimeTicks,CommunityRating,CriticRating,OfficialRating,DateCreated,DateLastMediaAdded,People,OriginalTitle,RecursiveItemCount,UserData'
  return compatibilityLatestRows(src, shelfID, limit, start, fields)
    .map(function (raw) { return compatibilityItem(src, raw, shelfID) })
}

const compatibilityCountCache = new Map()

/** 短期复用同一服务器、账号和媒体库的统计进度。 */
function compatibilityCountEntry(src, shelfID) {
  const key = compatibilitySessionKey(src) + ':' + shelfID
  const entry = compatibilityCountCache.get(key)
  return entry && entry.updatedAt + 10 * 60000 > Date.now() ? entry : undefined
}

/** 累计已读作品，留好下一页偏移；首屏已读的作品也参与统计。 */
function cacheCompatibilityCountPage(src, shelfID, limit, start, ids) {
  const key = compatibilitySessionKey(src) + ':' + shelfID
  let count = compatibilityCountEntry(src, shelfID)
  if (!count) {
    count = { ids: new Set(), next: 0, complete: false, updatedAt: Date.now() }
    if (compatibilityCountCache.size >= 64) compatibilityCountCache.delete(compatibilityCountCache.keys().next().value)
    compatibilityCountCache.set(key, count)
  }
  if (count.complete || start !== count.next) return count
  const previousSize = count.ids.size
  for (const id of ids) {
    if (id) count.ids.add(id)
  }
  count.next = start + ids.length
  count.complete = ids.length < limit
  count.updatedAt = Date.now()
  // 旧服务忽略游标时保留已读下限，等待下一次刷新。
  if (!count.complete && count.ids.size === previousSize) count.next = start
  return count
}

/** 在宿主的五秒时限内逐库补齐计数，下一次刷新从已读位置继续。 */
function countCompatibilityItems(src) {
  const deadline = Date.now() + 3800
  const views = compatibilityViews(src)
  let pending = views.filter(function (view) {
    const count = compatibilityCountEntry(src, view.Id)
    return !count || !count.complete
  })
  while (pending.length && Date.now() < deadline - 250) {
    pending = pending.filter(function (view) {
      const count = compatibilityCountEntry(src, view.Id)
      const start = count ? count.next : 0
      const remaining = deadline - Date.now()
      if (remaining < 250) return true
      // 深页用较小批次，避免较大的电影响应耗尽宿主时限。
      const limit = start > 0 ? 8 : 24
      try {
        const page = compatibilityLatestRows(src, view.Id, limit, start, 'ImageTags,BackdropImageTags', Math.min(1400, remaining))
        const updated = cacheCompatibilityCountPage(src, view.Id, limit, start, page.map(function (row) { return row.Id }))
        return !updated.complete && updated.next > start
      } catch (_) {
        // 单库失败时保留已读计数，避免把其它库的结果丢掉。
        return false
      }
    })
  }
  return views.reduce(function (total, view) {
    const count = compatibilityCountEntry(src, view.Id)
    return total + (count ? count.ids.size : 0)
  }, 0)
}

/** 读取当前账号可访问的影视媒体库。 */
function compatibilityViews(src) {
  return compatibilityItems(compatibilityCall(src, compatibilityUserPath(src) + '/Views')).filter(function (view) {
    return view.Id && !['music', 'photos', 'books', 'livetv', 'playlists'].includes(String(view.CollectionType || '').toLowerCase())
  })
}

/** 读取单个作品或分集的媒体源及用户进度。 */
function compatibilityDetail(src, id) {
  return compatibilityCall(src, compatibilityQuery(compatibilityUserPath(src) + '/Items/' + encodeURIComponent(id), {
    Fields: 'Overview,Genres,ProductionYear,PremiereDate,RunTimeTicks,CommunityRating,People,MediaSources,OriginalTitle,RecursiveItemCount,UserData,CanDownload,ProviderIds',
  }))
}

/** 将分集字段映射到宿主模型。播放时再查询媒体源与实际地址。 */
function compatibilityEpisode(src, itemId, raw) {
  return mapEpisode(src, itemId, {
    guid: raw.Id, title: raw.Name, season_number: raw.ParentIndexNumber, episode_number: raw.IndexNumber,
    overview: raw.Overview, air_date: raw.PremiereDate, duration: Number(raw.RunTimeTicks || 0) / 10000000,
    ts: Number(raw.UserData && raw.UserData.PlaybackPositionTicks || 0) / 10000000,
    watched: raw.UserData && raw.UserData.Played,
  }, 1)
}

/** 部分飞牛实例要求为分集请求显式传入 SeasonId。 */
function compatibilityEpisodes(src, id) {
  const path = '/Shows/' + encodeURIComponent(id)
  const params = { UserId: compatibilitySession(src, false).userId, Fields: 'Overview,PremiereDate,RunTimeTicks,MediaSources,Path,UserData,CanDownload' }
  const episodes = compatibilityItems(compatibilityCall(src, compatibilityQuery(path + '/Episodes', params), 'GET', undefined, true))
  if (episodes.length) return episodes
  const seasons = compatibilityItems(compatibilityCall(src, compatibilityQuery(path + '/Seasons', { UserId: params.UserId }), 'GET', undefined, true))
  return seasons.reduce(function (all, season) {
    if (!season.Id) return all
    const data = compatibilityCall(src, compatibilityQuery(path + '/Episodes', Object.assign({}, params, { SeasonId: season.Id })), 'GET', undefined, true)
    return all.concat(compatibilityItems(data))
  }, [])
}

/** 使用实测的原画路由，并把鉴权头交给宿主已有的播放和下载代理。 */
function resolveCompatibilityStream(src, itemID, episodeID) {
  const id = episodeID || itemID
  const raw = compatibilityDetail(src, id)
  const media = (raw.MediaSources || [])[0]
  try {
    const mapping = compatibilityNativeTarget(src, id, raw, itemID)
    nativePrepareMedia(src, mapping.remoteItemID, raw)
  } catch (_) {}
  const token = compatibilitySession(src, false).token
  const video = compatibilityBase(src) + '/Videos/' + encodeURIComponent(id)
  const params = { static: true, api_key: token }
  if (media && media.Id) params.MediaSourceId = media.Id
  return { url: compatibilityQuery(video + '/stream', params), headers: compatibilityHeaders(token) }
}

/** 读取兼容接口的续播条目，并把 Jellyfin ticks 转成秒。 */
function compatibilityResume(src, limit, shelfID, start) {
  const params = { Recursive: true, MediaTypes: 'Video', Limit: limit || 24, Fields: 'Overview,ProductionYear,RunTimeTicks,UserData,ImageTags,BackdropImageTags,ProviderIds' }
  if (shelfID) params.ParentId = shelfID
  if (start) params.StartIndex = start
  return compatibilityCall(src, compatibilityQuery(compatibilityUserPath(src) + '/Items/Resume', params), 'GET', undefined, true)
}

function compatibilityReport(src, epID, posSec, durSec, completed, endpoint) {
  const position = Number(posSec || 0)
  try {
    const mapping = compatibilityNativeTarget(src, epID)
    nativePlaybackRecord(src, mapping.remoteItemID, posSec, durSec, completed)
    if (endpoint === 'Stopped' && !nativeVerifyPlayback(src, mapping.remoteItemID, position, completed)) {
      throw new Error('飞牛原生记录回读不一致')
    }
    return
  } catch (error) {
    if (!error.nativeUnsupported) throw error
  }
  compatibilityCall(src, '/Sessions/Playing/' + endpoint, 'POST', {
    ItemId: epID,
    PositionTicks: Math.max(0, Math.round(position * 10000000)),
    PlayMethod: 'DirectPlay',
    CanSeek: true,
    IsMuted: false,
    IsPaused: false,
    EventName: completed ? 'stop' : 'timeupdate',
    Failed: false,
    PlaySessionId: 'anikino-' + anikino.crypto.md5(String(src.id || src.url) + '|' + epID).slice(0, 16),
  })
  if (completed) {
    compatibilityCall(src, compatibilityUserPath(src) + '/PlayedItems/' + encodeURIComponent(epID), 'POST')
  }
}

function compatibilityBookmark(src, episodeID, itemID) {
  try {
    const mapping = compatibilityNativeTarget(src, episodeID, undefined, itemID)
    const native = nativePlaybackBookmark(src, mapping.remoteItemID)
    if (native) return native
  } catch (_) {
    // 兼容服务没有原生签名接口时继续查询其用户数据。
  }
  const user = compatibilityDetail(src, episodeID).UserData || {}
  const updatedAt = Date.parse(user.LastPlayedDate || '') || 0
  return updatedAt ? {
    positionSec: Number(user.PlaybackPositionTicks || 0) / 10000000,
    played: Boolean(user.Played),
    updatedAt: updatedAt,
  } : null
}

const compatibilityAPI = {
  testConnection: function (src, session) {
    compatibilityViews(src)
    return Object.assign({}, src, { token: session.token, userId: session.userId, online: true })
  },
  countItems: countCompatibilityItems,
  listHomeShelves: function (src) {
    return compatibilityViews(src).map(function (view) {
      const items = compatibilityLatest(src, view.Id, 24)
      const count = cacheCompatibilityCountPage(src, view.Id, 24, 0, items.map(function (item) { return item.id }))
      return { id: view.Id, sourceId: src.id || '', title: view.Name || '影视库', kind: 'library', totalCount: Math.max(items.length, count.ids.size), items: items }
    })
  },
  listShelfItemsPage: compatibilityShelfPage,
  queryShelfPage: function (src, shelfID, ascending, start, filter) { return compatibilityShelfPage(src, shelfID, ascending, start, filter) },
  searchItems: function (src, keyword, limit) {
    const query = String(keyword || '').trim()
    if (!query) return []
    const data = compatibilityCall(src, compatibilityQuery(compatibilityUserPath(src) + '/Items', {
      SearchTerm: query, IncludeItemTypes: 'Series,Movie', Recursive: true,
      Fields: 'Overview,Genres,ProductionYear,PremiereDate,RunTimeTicks,CommunityRating,People,OriginalTitle,RecursiveItemCount,UserData,ProviderIds',
      Limit: limit > 0 ? limit : 30,
    }))
    return compatibilityItems(data).map(function (raw) { return compatibilityItem(src, raw, '') })
  },
  getWorkSummary: function (src, itemID) { return compatibilityItem(src, compatibilityDetail(src, itemID), '') },
  getPlayDetail: function (src, itemID) {
    const raw = compatibilityDetail(src, itemID)
    const rows = raw.Type === 'Series' ? compatibilityEpisodes(src, itemID) : [raw]
    const episodes = rows.map(function (row) { return compatibilityEpisode(src, itemID, row) })
    let resume = episodes[0]
    let latest = 0
    episodes.forEach(function (episode, index) {
      const user = rows[index].UserData || {}
      const updatedAt = Date.parse(user.LastPlayedDate || '') || 0
      if (!episode.played && episode.positionSec > 5 && updatedAt > latest) {
        latest = updatedAt
        resume = episode
      }
    })
    return { item: compatibilityItem(src, raw, ''), episodes: episodes, lastEpisodeId: resume ? resume.id : '', lastPosition: resume ? resume.positionSec : 0, isAdmin: false }
  },
  resolveStream: resolveCompatibilityStream,
  getImageHeaders: function (src) { return compatibilityHeaders(compatibilitySession(src, false).token) },
  listContinueWatching: function (src, limit) {
    return compatibilityItems(compatibilityResume(src, limit)).map(function (raw) {
      const episode = compatibilityEpisode(src, raw.SeriesId || raw.Id, raw)
      const date = Date.parse(raw.UserData && raw.UserData.LastPlayedDate || '') || 0
      return {
        historyId: 'remote:' + (src.id || '') + ':' + raw.Id, item: compatibilityItem(src, raw, ''), episodeId: raw.Id,
        season: episode.season, episode: episode.episode, episodeTitle: episode.episodeTitle, positionSec: episode.positionSec,
        durationSec: episode.durationSec, completed: episode.played, updatedAt: date,
      }
    })
  },
  listShelfResumePage: function (src, shelfID, keyword, start) {
    const size = 50
    const data = compatibilityResume(src, size, shelfID, start)
    const rows = compatibilityItems(data)
    const query = String(keyword || '').toLowerCase()
    const items = rows.filter(function (raw) { return String(raw.Name || '').toLowerCase().includes(query) })
      .map(function (raw) { return compatibilityItem(src, raw, shelfID) })
    const end = start + rows.length
    const count = Number(data.TotalRecordCount) || 0
    return { items: items, start: start, total: 0, nextStart: rows.length && (count ? end < count : rows.length === size) ? end : 0 }
  },
  getPlaybackBookmark: function (src, itemID, episodeID) {
    return compatibilityBookmark(src, episodeID, itemID)
  },
  reportProgress: function (src, episodeID, position, duration, completed) {
    compatibilityReport(src, episodeID, position, duration, completed, 'Progress')
  },
  reportStopped: function (src, episodeID, position, duration, completed) {
    compatibilityReport(src, episodeID, position, duration, completed, 'Stopped')
  },
  setPlayed: function (src, itemID, episodeID, played) {
    const target = episodeID || itemID
    try {
      const mapping = compatibilityNativeTarget(src, target)
      nativeSetPlayed(src, mapping.remoteItemID, played)
    } catch (error) {
      try {
        compatibilityCall(src, compatibilityUserPath(src) + '/PlayedItems/' + encodeURIComponent(target), played ? 'POST' : 'DELETE')
      } catch (_) {
        throw error
      }
    }
  },
}
compatibilityAPI.listWatchHistory = compatibilityAPI.listContinueWatching

// 在插件入口选择协议，原生旧版仍复用原有实现。
module.exports = Object.keys(nativeAPI).reduce(function (exports, name) {
  if (!compatibilityAPI[name]) {
    exports[name] = nativeAPI[name]
    return exports
  }
  exports[name] = function (src, ...args) {
    const isTest = name === 'testConnection'
    const session = compatibilitySession(src, isTest)
    if (!session) return nativeAPI[name](src, ...args)
    return isTest ? compatibilityAPI[name](src, session) : compatibilityAPI[name](src, ...args)
  }
  return exports
}, {})
