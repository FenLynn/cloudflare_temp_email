// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDashboardInboxClient } from '../dashboard-inbox'

function host(origin = 'https://660415.xyz') {
  const target = new EventTarget()
  return Object.assign(target, { location: { search: '?parent_origin=' + encodeURIComponent(origin) }, parent: { postMessage: vi.fn() } })
}
function reply(target, message, origin = 'https://660415.xyz', source = target.parent) {
  const event = new Event('message'); Object.assign(event, { source, origin, data: message }); target.dispatchEvent(event)
}
afterEach(() => vi.useRealTimers())
describe('read-only dashboard inbox client', () => {
  it('accepts only the expected parent and request ID, without sending credentials', async () => {
    const target = host(), client = createDashboardInboxClient(target)
    const pending = client.read({ limit: 20 })
    const [request, origin] = target.parent.postMessage.mock.calls[0]
    expect(origin).toBe('https://660415.xyz')
    expect(Object.keys(request).sort()).toEqual(['channel', 'id', 'query', 'type'])
    const response = { ...request, type: 'result', ok: true, payload: { results: [{ id: 7 }] } }
    const forged = { ...response, payload: { forbidden: true } }
    reply(target, forged, 'https://foreign.test'); reply(target, forged, origin, {})
    reply(target, { ...forged, id: 'unknown' })
    expect(client.read).toBeTypeOf('function')
    reply(target, response); expect(await pending).toEqual(response.payload)
    client.destroy()
  })
  it('rejects foreign parents, standalone pages, expired requests and destroyed clients', async () => {
    const foreign = createDashboardInboxClient(host('https://foreign.test'))
    await expect(foreign.read({})).rejects.toThrow('本人工作台'); foreign.destroy()
    const alone = host(); alone.parent = alone
    const standalone = createDashboardInboxClient(alone)
    await expect(standalone.read({})).rejects.toThrow('本人工作台'); standalone.destroy()
    vi.useFakeTimers()
    const target = host(), client = createDashboardInboxClient(target)
    const timed = expect(client.read({})).rejects.toThrow('超时')
    await vi.advanceTimersByTimeAsync(17000); await timed
    const closed = expect(client.read({})).rejects.toThrow('已关闭'); client.destroy(); await closed
    await expect(client.read({})).rejects.toThrow('本人工作台')
  })
})
