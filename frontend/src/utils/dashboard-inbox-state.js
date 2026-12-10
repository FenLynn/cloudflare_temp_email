export const INBOX_PREFERENCES_KEY = 'sci-mail-inbox-preferences-v1'
export const INBOX_VIEW_KEY = 'sci-mail-inbox-view-v1'
const DEFAULT_PREFERENCES = { version: 1, previewCollapsed: false, listWidth: 50 }
const DEFAULT_VIEW = { version: 1, address: '', keyword: '', page: 1, total: 0, selectedId: null,
  listScrollTop: 0, readerScrollTop: 0, textMode: false }

const number = (value, min, max, fallback) => typeof value === 'number' && Number.isFinite(value)
  ? Math.min(max, Math.max(min, value)) : fallback
const integer = (value, min, max, fallback) => Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback

function preferences(value = {}) {
  return { version: 1, previewCollapsed: value.previewCollapsed === true,
    listWidth: number(value.listWidth, 35, 65, 50) }
}

function view(value = {}, codes = []) {
  const address = typeof value.address === 'string' && value.address.length <= 254 && !/[\r\n\0]/.test(value.address)
    ? value.address.trim() : ''
  let keyword = typeof value.keyword === 'string' ? value.keyword.slice(0, 200) : ''
  const compactQuery = keyword.replace(/[\s-]+/g, '')
  // A code pasted into search is useful in memory, but must not be persisted with UI state.
  if (/^(?=.*\d)[a-z0-9]{4,16}$/i.test(compactQuery)
    || codes.some(code => code && keyword.toLowerCase().includes(String(code).toLowerCase()))) keyword = ''
  return { version: 1, address, keyword, page: integer(value.page, 1, 50001, 1),
    total: integer(value.total, 0, Number.MAX_SAFE_INTEGER, 0),
    selectedId: integer(value.selectedId, 1, Number.MAX_SAFE_INTEGER, null),
    listScrollTop: number(value.listScrollTop, 0, 10000000, 0),
    readerScrollTop: number(value.readerScrollTop, 0, 10000000, 0), textMode: value.textMode === true }
}

export function createInboxViewStorage(host = window) {
  const read = (kind, key, fallback, sanitize) => {
    try {
      const raw = host[kind].getItem(key)
      if (!raw || raw.length > 4096) return { ...fallback }
      const value = JSON.parse(raw)
      return value && value.version === 1 ? sanitize(value) : { ...fallback }
    } catch { return { ...fallback } }
  }
  const write = (kind, key, value) => {
    try { host[kind].setItem(key, JSON.stringify(value)) } catch { /* Storage is optional, never an entry requirement. */ }
  }
  return {
    readPreferences: () => read('localStorage', INBOX_PREFERENCES_KEY, DEFAULT_PREFERENCES, preferences),
    savePreferences: value => write('localStorage', INBOX_PREFERENCES_KEY, preferences(value)),
    readView: () => read('sessionStorage', INBOX_VIEW_KEY, DEFAULT_VIEW, view),
    saveView: (value, codes = []) => write('sessionStorage', INBOX_VIEW_KEY, view(value, codes)),
  }
}
