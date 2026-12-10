// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { inboxSender, inboxPreview, inboxDate, inboxDocument, releaseInboxMails } from '../dashboard-inbox-view'

describe('compact read-only inbox presentation', () => {
  it('keeps sender names readable without changing the original address', () => {
    expect(inboxSender('"GitHub" <notifications@github.com>')).toBe('GitHub')
    expect(inboxSender('<notifications@github.com>')).toBe('<notifications@github.com>')
    expect(inboxSender('sender@example.test')).toBe('sender@example.test')
    expect(inboxSender(null)).toBe('')
  })
  it('makes a single-line preview without treating mail HTML as page markup', () => {
    expect(inboxPreview({ text: ' First\n second\t third ' })).toBe('First second third')
    expect(inboxPreview({ message: '<p>Hello &amp; goodbye</p><script>bad()</script>' })).toBe('Hello & goodbye')
    expect(inboxPreview({})).toBe('')
  })
  it('interprets database timestamps as UTC and preserves explicit offsets', () => {
    expect(inboxDate('2026-12-10 04:00:00', true)).toBe('12/10 04:00 UTC')
    expect(inboxDate('2026-12-10T12:00:00+08:00', true, true)).toBe('2026/12/10 04:00 UTC')
    expect(inboxDate('2026-12-10T04:00:00Z', false)).toBe(inboxDate('2026-12-10 04:00:00', false))
    expect(inboxDate('invalid')).toBe('—')
    expect(inboxDate(null)).toBe('—')
  })
  it('isolates rich email without scripts, event handlers, forms or parent navigation', () => {
    const doc = new DOMParser().parseFromString(inboxDocument({ message: '<h1>Invoice</h1><img src="https://example.test/logo.png" onerror="bad()"><script>bad()</script><a href="javascript:bad()">bad link</a><iframe src="https://foreign.test"></iframe>' }), 'text/html')
    expect(doc.querySelector('h1').textContent).toBe('Invoice')
    expect(doc.querySelector('script, iframe, [onerror]')).toBeNull()
    expect(doc.querySelector('a').getAttribute('href')).toBeNull()
    expect(doc.querySelector('base').target).toBe('_blank')
    expect(doc.querySelector('meta[http-equiv]').content).toContain("form-action 'none'")
    expect(doc.querySelector('img').src).toBe('https://example.test/logo.png')
  })
  it('releases local attachment URLs without revoking external links', () => {
    const revoke = vi.fn()
    vi.stubGlobal('URL', { revokeObjectURL: revoke })
    try {
      releaseInboxMails([{ attachments: [{ url: 'blob:attachment' }, { url: 'https://example.test/file' }] }, {}])
      expect(revoke.mock.calls).toEqual([['blob:attachment']])
    } finally { vi.unstubAllGlobals() }
  })
})
