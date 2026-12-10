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
