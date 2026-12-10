// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { inboxSender, inboxPreview, inboxDate, inboxDocument, inboxVerificationCode, releaseInboxMails } from '../dashboard-inbox-view'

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
  it('reuses an explicit existing extraction before looking for a local code', () => {
    expect(inboxVerificationCode({ metadata: JSON.stringify({ ai_extract: { type: 'auth_code', result: 'Ab-12 34' } }), text: '验证码 987654' })).toBe('Ab1234')
    expect(inboxVerificationCode({ metadata: { ai_extract: { type: 'auth_code', result: 'ABCDEF' } } })).toBe('ABCDEF')
    expect(inboxVerificationCode({ metadata: '{bad', text: '验证码：123456' })).toBe('123456')
    expect(inboxVerificationCode({ metadata: JSON.stringify({ ai_extract: { type: 'auth_link', result: 'https://example.test/123456' } }) })).toBe('')
  })
  it.each([
    ['验证码是 012345，请勿泄露', '012345'],
    ['Your verification code is: 123-456', '123456'],
    ['Security code: A1B2C3', 'A1B2C3'],
    ['Your one-time password is 123 456', '123456'],
    ['654321 is your verification code', '654321'],
    ['778899 是您的验证码', '778899'],
    ['验证码：【123456】', '123456'],
    ['OTP: 1234. Valid for five minutes.', '1234'],
  ])('finds a clearly labelled local code in %s', (text, expected) => {
    expect(inboxVerificationCode({ text })).toBe(expected)
  })
  it('reads HTML code content without using attributes, scripts or unrelated numbers', () => {
    expect(inboxVerificationCode({ message: '<p>验证码</p><b>334455</b><a href="https://example.test/998877">登录</a>' })).toBe('334455')
    for (const text of ['订单 123456，金额 49.00，日期 2026-12-10', 'verification code is 123456789', '验证码：2026-12-10', 'Your code is unavailable', '验证码 123456，旧验证码 654321']) {
      expect(inboxVerificationCode({ text })).toBe('')
    }
    expect(inboxVerificationCode({ text: '验证码 123456，验证码 123456' })).toBe('123456')
    expect(inboxVerificationCode({})).toBe('')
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
