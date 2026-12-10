const CHANNEL = 'sci-mail-inbox-v1'
const DASHBOARD_ORIGINS = new Set(['https://660415.xyz'])

export function createDashboardInboxClient(host = window) {
  const origin = new URLSearchParams(host.location.search).get('parent_origin')
  const trusted = host.parent !== host && DASHBOARD_ORIGINS.has(origin)
  const pending = new Map()
  let disposed = false
  const onMessage = event => {
    if (event.source !== host.parent || event.origin !== origin || event.data?.channel !== CHANNEL || event.data.type !== 'result') return
    const entry = pending.get(event.data.id)
    if (!entry) return
    pending.delete(event.data.id); clearTimeout(entry.timer)
    if (event.data.ok) entry.resolve(event.data.payload)
    else entry.reject(new Error(event.data.error || '邮件读取失败'))
  }
  host.addEventListener('message', onMessage)
  return {
    read(query) {
      if (!trusted || disposed) return Promise.reject(new Error('请从本人工作台的「邮件」入口打开'))
      if (pending.size >= 2) return Promise.reject(new Error('正在读取，请稍后重试'))
      const id = crypto.randomUUID()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('工作台连接超时，请重新检查登录后刷新')) }, 17000)
        pending.set(id, { resolve, reject, timer })
        host.parent.postMessage({ channel: CHANNEL, type: 'inbox', id, query }, origin)
      })
    },
    destroy() {
      disposed = true; host.removeEventListener('message', onMessage)
      for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('邮件页面已关闭')) }
      pending.clear()
    },
  }
}
