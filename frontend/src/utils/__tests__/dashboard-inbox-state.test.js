import { describe, expect, it } from 'vitest'
import { createInboxViewStorage, INBOX_PREFERENCES_KEY, INBOX_VIEW_KEY } from '../dashboard-inbox-state'

function storage() {
  const data = new Map()
  return { data, getItem: key => data.get(key) || null, setItem: (key, value) => data.set(key, value) }
}

describe('mailbox UI-only state', () => {
  it('keeps layout preferences across sessions but browsing position in session storage only', () => {
    const host = { localStorage: storage(), sessionStorage: storage() }, state = createInboxViewStorage(host)
    state.savePreferences({ listWidth: 43, previewCollapsed: true })
    state.saveView({ address: 'owner@example.test', keyword: 'invoice', page: 3, total: 81,
      selectedId: 31, listScrollTop: 420, readerScrollTop: 90, textMode: true })
    expect(state.readPreferences()).toEqual({ version: 1, listWidth: 43, previewCollapsed: true })
    expect(state.readView()).toEqual({ version: 1, address: 'owner@example.test', keyword: 'invoice',
      page: 3, total: 81, selectedId: 31, listScrollTop: 420, readerScrollTop: 90, textMode: true })
    expect([...host.localStorage.data.keys()]).toEqual([INBOX_PREFERENCES_KEY])
    expect([...host.sessionStorage.data.keys()]).toEqual([INBOX_VIEW_KEY])
    const newSession = createInboxViewStorage({ localStorage: host.localStorage, sessionStorage: storage() })
    expect(newSession.readView().selectedId).toBeNull()
    expect(newSession.readPreferences().listWidth).toBe(43)
  })
  it('serializes an explicit allowlist, never mail content, extraction, credentials or copy results', () => {
    const host = { localStorage: storage(), sessionStorage: storage() }, state = createInboxViewStorage(host)
    const extra = { raw: 'PRIVATE MIME', subject: 'PRIVATE SUBJECT', message: '<p>PRIVATE BODY</p>',
      text: 'PRIVATE BODY', metadata: { result: '123456' }, verificationCode: '123456', copiedId: 12,
      attachments: ['blob:private'], token: 'private-token' }
    state.saveView({ page: 2, selectedId: 12, ...extra })
    state.savePreferences({ listWidth: 40, ...extra })
    const serialized = [...host.localStorage.data.values(), ...host.sessionStorage.data.values()].join('')
    expect(serialized).not.toMatch(/PRIVATE|123456|blob:|private-token|raw|subject|metadata|copiedId|attachments/)
    expect(state.readView().selectedId).toBe(12)
  })
  it('does not persist a code pasted into the search box', () => {
    const host = { sessionStorage: storage() }, state = createInboxViewStorage(host)
    for (const keyword of ['123456', 'AB-12 34', '验证码 ABCDEF']) {
      state.saveView({ keyword }, ['ABCDEF'])
      expect(state.readView().keyword).toBe('')
    }
    state.saveView({ keyword: 'invoice for December' })
    expect(state.readView().keyword).toBe('invoice for December')
  })
  it('bounds corrupted values and ignores incompatible versions', () => {
    const host = { localStorage: storage(), sessionStorage: storage() }, state = createInboxViewStorage(host)
    host.sessionStorage.setItem(INBOX_VIEW_KEY, JSON.stringify({ version: 1, page: 0, total: -1,
      selectedId: '31', listScrollTop: -20, readerScrollTop: 1e20, address: 'bad\r\naddress' }))
    expect(state.readView()).toMatchObject({ page: 1, total: 0, selectedId: null, listScrollTop: 0, readerScrollTop: 10000000, address: '' })
    host.localStorage.setItem(INBOX_PREFERENCES_KEY, JSON.stringify({ version: 1, listWidth: 900 }))
    expect(state.readPreferences().listWidth).toBe(65)
    for (const raw of ['{bad', 'null', JSON.stringify({ version: 7, page: 3 }), 'x'.repeat(5000)]) {
      host.sessionStorage.setItem(INBOX_VIEW_KEY, raw)
      expect(state.readView().page).toBe(1)
    }
  })
  it('works when browser storage is unavailable or full', () => {
    const host = { get localStorage() { throw new Error('blocked') }, get sessionStorage() { throw new Error('blocked') } }
    const state = createInboxViewStorage(host)
    expect(state.readPreferences().listWidth).toBe(50)
    expect(state.readView().page).toBe(1)
    expect(() => state.savePreferences({ listWidth: 40 })).not.toThrow()
    expect(() => state.saveView({ selectedId: 5 })).not.toThrow()
  })
})
