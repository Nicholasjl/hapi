import { afterEach, describe, expect, it } from 'bun:test'
import { EtcdClient } from './etcdClient'

const servers: Array<{ stop: (force: boolean) => unknown }> = []

/** An etcd member that counts requests, and never answers while `cutOff` is set. */
function member() {
    const state = { requests: 0, cutOff: false, url: '' }
    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: async () => {
            state.requests += 1
            if (state.cutOff) await new Promise(() => undefined)
            return Response.json({ result: { TTL: '30' } })
        }
    })
    servers.push(server)
    state.url = `http://127.0.0.1:${server.port}`
    return state
}

afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true)
})

describe('EtcdClient', () => {
    it('stays with the member that answered instead of waiting for a cut off one every time', async () => {
        const [local, remote] = [member(), member()]
        const client = new EtcdClient([local.url, remote.url], 200)
        expect(await client.renewLease('1')).toBe(true)
        expect(remote.requests).toBe(0)

        local.cutOff = true
        expect(await client.renewLease('1')).toBe(true)
        expect(await client.renewLease('1')).toBe(true)
        expect({ local: local.requests, remote: remote.requests }).toEqual({ local: 2, remote: 2 })

        local.cutOff = false
        remote.cutOff = true
        expect(await client.renewLease('1')).toBe(true)
        expect(local.requests).toBe(3)
    })
})
