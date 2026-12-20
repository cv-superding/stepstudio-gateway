// Step Studio attachment upload (images / files) for the local gateway.
// Mirrors the web client: presign -> direct upload to TOS -> confirm.
// Attachments are scoped to the project that will receive the chat.send.

import { api } from './transport.mjs'
import { httpError } from './errors.mjs'

export const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024

const EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
}

export function safeFileName(name, mediaType) {
  const base = String(name || '').replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '').slice(0, 80)
  if (base && /\./.test(base)) return base
  const ext = EXT_BY_MIME[mediaType] || 'bin'
  return (base || 'attachment') + '.' + ext
}

/** Decode a data: URL into bytes + media type. */
export function decodeDataUrl(url) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(url || ''))
  if (!m) return null
  const mediaType = (m[1] || 'application/octet-stream').toLowerCase()
  const payload = m[3] || ''
  let bytes
  if (m[2]) bytes = Buffer.from(payload, 'base64')
  else bytes = Buffer.from(decodeURIComponent(payload), 'utf8')
  if (bytes.length === 0) return null
  if (bytes.length > MAX_ATTACHMENT_BYTES) throw httpError(413, '图片超过 12MB 上限')
  return { bytes, mediaType }
}

/** Fetch an http(s) image URL with a size cap. */
export async function fetchImage(url, signal) {
  const res = await fetch(url, { signal: signal ?? AbortSignal.timeout(30_000) })
  if (!res.ok) throw httpError(400, `下载图片失败（HTTP ${res.status}）`)
  const len = Number(res.headers.get('content-length'))
  if (Number.isFinite(len) && len > MAX_ATTACHMENT_BYTES) throw httpError(413, '图片超过 12MB 上限')
  const buf = Buffer.from(await res.arrayBuffer())
  if (!buf.length) throw httpError(400, '图片为空')
  if (buf.length > MAX_ATTACHMENT_BYTES) throw httpError(413, '图片超过 12MB 上限')
  const mediaType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || 'image/png'
  return { bytes: buf, mediaType }
}

function checkPresign(json, projectId) {
  const bad = () => httpError(502, '附件上传预签名响应无效')
  if (!json || typeof json !== 'object') throw bad()
  if (typeof json.uploadUrl !== 'string' || typeof json.key !== 'string') throw bad()
  let u
  try {
    u = new URL(json.uploadUrl)
  } catch {
    throw bad()
  }
  if (u.protocol !== 'https:') throw bad()
  const parts = json.key.split('/')
  const prefix = projectId ? `pending-${projectId}` : 'pending-draft'
  if (parts.length !== 3 || parts[0] !== 'attachments' || !parts[2]) throw bad()
  if (projectId ? parts[1] !== prefix : !parts[1].startsWith(prefix)) throw bad()
  if (!json.fields || typeof json.fields !== 'object' || Array.isArray(json.fields)) throw bad()
  return json
}

function checkConfirm(json) {
  const bad = () => httpError(502, '附件上传确认响应无效')
  if (!json || typeof json !== 'object') throw bad()
  if (typeof json.key !== 'string' || !json.key || typeof json.name !== 'string') throw bad()
  if (typeof json.mediaType !== 'string' || !json.mediaType) throw bad()
  if (json.size === undefined || json.size === null || !/^\d+$/.test(String(json.size))) throw bad()
  return {
    key: json.key,
    name: json.name,
    mediaType: json.mediaType,
    size: String(json.size),
    path: '',
  }
}

/**
 * Upload one attachment into a project (or as a draft when projectId is null).
 * Returns the attachment record the chat payload expects.
 */
export async function uploadAttachment(tr, cookie, { projectId, name, mediaType, bytes, signal, onCookieRefresh } = {}) {
  if (!bytes?.length) throw httpError(400, '附件内容为空')
  const base = projectId
    ? `/projects/${encodeURIComponent(projectId)}/attachments`
    : '/attachment-drafts'
  const fileName = safeFileName(name, mediaType)
  const pre = await api(tr, cookie, `${base}/presign`, {
    method: 'POST',
    body: { name: fileName, mediaType },
    signal,
    onCookieRefresh,
  })
  if (!pre.ok) throw httpError(pre.status >= 400 ? pre.status : 502, `附件预签名失败（HTTP ${pre.status}）`)
  const presign = checkPresign(pre.json, projectId)

  const form = new FormData()
  for (const [k, v] of Object.entries(presign.fields)) form.append(k, v)
  form.append('file', new Blob([bytes], { type: mediaType }), fileName)
  const up = await fetch(presign.uploadUrl, { method: 'POST', body: form, signal: signal ?? AbortSignal.timeout(120_000) })
  if (!up.ok) throw httpError(502, `附件上传失败（HTTP ${up.status}）`)

  const confirmed = await api(tr, cookie, `${base}/confirm`, {
    method: 'POST',
    body: { key: presign.key, name: fileName },
    signal,
    onCookieRefresh,
  })
  if (!confirmed.ok) throw httpError(confirmed.status >= 400 ? confirmed.status : 502, `附件确认失败（HTTP ${confirmed.status}）`)
  return checkConfirm(confirmed.json)
}

/** Move draft attachments into a project after it was created. */
export async function rebindAttachments(tr, cookie, projectId, keys, { signal, onCookieRefresh } = {}) {
  if (!keys.length) return []
  const r = await api(tr, cookie, `/projects/${encodeURIComponent(projectId)}/attachments/rebind`, {
    method: 'POST',
    body: { keys },
    signal,
    onCookieRefresh,
  })
  if (!r.ok || !Array.isArray(r.json?.attachments)) throw httpError(502, '附件归位失败')
  return r.json.attachments
}
