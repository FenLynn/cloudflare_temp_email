import DOMPurify from 'dompurify'

export function inboxSender(source = '') {
  source = String(source || '')
  const name = source.replace(/\s*<[^>]+>\s*$/, '').replace(/^"|"$/g, '').trim()
  return name || source
}

export function inboxPreview(mail) {
  if (mail.text) return mail.text.replace(/\s+/g, ' ').trim()
  const doc = new DOMParser().parseFromString(DOMPurify.sanitize(mail.message || ''), 'text/html')
  return (doc.body.textContent || '').replace(/\s+/g, ' ').trim()
}

export function inboxVerificationCode(mail) {
  const normalize = (value, explicit = false) => {
    if (typeof value !== 'string' || /^\d{4}[-/]\d{2}[-/]\d{2}$/.test(value.trim())) return ''
    const code = value.trim().replace(/[\s-]+/g, '')
    return (explicit ? /^[a-z0-9]{4,16}$/i : /^(?=.*\d)[a-z0-9]{4,8}$/i).test(code) ? code : ''
  }
  try {
    const metadata = typeof mail.metadata === 'string' ? JSON.parse(mail.metadata) : mail.metadata
    if (metadata?.ai_extract?.type === 'auth_code') {
      const code = normalize(metadata.ai_extract.result, true)
      if (code) return code
    }
  } catch { /* A missing or malformed extraction must not hide the email. */ }
  const text = `${mail.subject || ''}\n${inboxPreview(mail)}`.slice(0, 8000)
  const label = '(?:临时验证码|验证码|校验码|认证码|动态码|安全码|确认码|登录码|登录代码|一次性密码|\\b(?:verification|security|authentication|confirmation|login|access|sign[ -]?in)[ -]+code\\b|\\bone[ -]time[ -]+(?:code|password)\\b|\\byour[ -]+code\\b|\\b(?:otp|passcode)\\b)'
  const token = '(?:\\d{2,4}(?:[ -]\\d{2,4}){1,2}|[a-z0-9]{2,4}(?:-[a-z0-9]{2,4}){1,2}|[a-z0-9]{4,8})'
  const patterns = [
    new RegExp(`${label}\\s*(?:(?:is|为|是)\\s*)?[:：=]?\\s*[\\[【(（]?\\s*(${token})(?![a-z0-9])`, 'gi'),
    new RegExp(`(?<![a-z0-9])(${token})\\s*(?:is\\s+(?:your\\s+)?|是(?:您的|你的)?)${label}`, 'gi'),
  ]
  const candidates = new Set()
  for (const pattern of patterns) for (const match of text.matchAll(pattern)) {
    const code = normalize(match[1])
    if (code) candidates.add(code)
  }
  // Multiple distinct codes can belong to quoted history. Do not guess which one to copy.
  return candidates.size === 1 ? [...candidates][0] : ''
}

export function inboxDate(value, utc = false, full = false) {
  const normalized = String(value || '').trim().replace(' ', 'T')
  const date = new Date(/(?:Z|[+-]\d\d:\d\d)$/i.test(normalized) ? normalized : normalized + 'Z')
  if (Number.isNaN(date.getTime())) return '—'
  const get = part => date[`${utc ? 'getUTC' : 'get'}${part}`]()
  const pad = n => String(n).padStart(2, '0')
  return `${full ? get('FullYear') + '/' : ''}${pad(get('Month') + 1)}/${pad(get('Date'))} ${pad(get('Hours'))}:${pad(get('Minutes'))}${utc ? ' UTC' : ''}`
}

// HTML mail stays in a scriptless sandbox, separate from the parent bridge and Admin.
export function inboxDocument(mail, dark = false) {
  const html = DOMPurify.sanitize(mail.message || '', { ADD_ATTR: ['target'] })
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data: blob:; style-src 'unsafe-inline' https:; font-src https: data:; base-uri 'none'; form-action 'none'"><base target="_blank"><style>body{margin:0;padding:20px 22px;font:14px/1.7 system-ui,sans-serif;overflow-wrap:anywhere;color:${dark ? '#e1e7ef' : '#263445'};background:${dark ? '#181c23' : '#fff'}}img{max-width:100%;height:auto}pre{white-space:pre-wrap}table{max-width:100%}a{color:${dark ? '#91b7ff' : '#2563eb'}}</style></head><body>${html}</body></html>`
}

export function releaseInboxMails(mails) {
  for (const mail of mails) for (const attachment of mail.attachments || []) {
    if (attachment.url?.startsWith('blob:')) URL.revokeObjectURL(attachment.url)
  }
}
