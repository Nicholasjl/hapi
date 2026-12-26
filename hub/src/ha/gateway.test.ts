import type { Server } from 'bun'
import { afterEach, describe, expect, it } from 'bun:test'
import { HubGateway } from './gateway'

type FakeHub = { term: number | null; name: string; healthDelayMs: number; server: Server<undefined> }

const hubs: FakeHub[] = []
let gateway: HubGateway | null = null

function startHub(name: string, term: number | null): FakeHub {
    const hub = { name, term, healthDelayMs: 0 } as FakeHub
    hub.server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        idleTimeout: 0,
        async fetch(request, server) {
            const { pathname } = new URL(request.url)
            if (pathname === '/health') {
                await Bun.sleep(hub.healthDelayMs)
                return Response.json(hub.term === null ? {} : { clusterTerm: hub.term })
            }
            if (pathname === '/socket') return server.upgrade(request) ? undefined : new Response(null, { status: 400 })
            if (pathname === '/events') {
                return new Response(new ReadableStream({
                    start: (controller) => controller.enqueue(new TextEncoder().encode(`data: ${name}\n\n`))
                }), { headers: { 'content-type': 'text/event-stream' } })
            }
            return new Response(name)
        },
        websocket: { message: (socket, message) => { socket.send(`${name}:${message}`) } }
    })
    hubs.push(hub)
    return hub
}

async function startGateway(): Promise<string> {
    gateway = await HubGateway.start({
        listenHost: '127.0.0.1',
        listenPort: 0,
        upstreams: hubs.map((hub) => `http://127.0.0.1:${hub.server.port}`)
    })
    return `http://127.0.0.1:${gateway.port}`
}

async function untilServedBy(url: string, name: string): Promise<void> {
    const deadline = Date.now() + 5_000
    while (await fetch(url, { keepalive: false }).then((response) => response.text(), () => null) !== name) {
        if (Date.now() > deadline) throw new Error(`${name} never served the gateway`)
        await Bun.sleep(50)
    }
}

afterEach(async () => {
    await gateway?.stop()
    gateway = null
    for (const hub of hubs.splice(0)) await hub.server.stop(true)
})

describe('HubGateway', () => {
    it('forwards to the hub with the highest term', async () => {
        startHub('replaced', 3)
        startHub('primary', 4)
        expect(await (await fetch(await startGateway())).text()).toBe('primary')
    })

    it('passes event streams and WebSockets, and cuts them when the primary changes', async () => {
        startHub('first', 1)
        const second = startHub('second', null)
        const url = await startGateway()

        const reader = (await fetch(`${url}/events`)).body!.getReader()
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: first\n\n')
        const socket = new WebSocket(`${url.replace('http', 'ws')}/socket`)
        const closed = Promise.withResolvers<void>()
        const answer = Promise.withResolvers<unknown>()
        socket.onopen = () => socket.send('ping')
        socket.onmessage = (event) => answer.resolve(event.data)
        socket.onclose = () => closed.resolve()
        expect(await answer.promise).toBe('first:ping')

        second.term = 2
        await closed.promise
        await expect(reader.read().then((part) => { if (part.done) throw new Error('ended') })).rejects.toThrow()
        await untilServedBy(url, 'second')
    })

    it('answers 503 rather than route to a replaced primary', async () => {
        startHub('old', 1)
        const current = startHub('current', 2)
        const url = await startGateway()
        expect(await (await fetch(url, { keepalive: false })).text()).toBe('current')

        current.term = null
        await Bun.sleep(1_300)
        const response = await fetch(url, { keepalive: false })
        expect(response.status).toBe(503)
        expect(await response.json()).toMatchObject({ code: 'no_primary' })
    })

    it('keeps serving through a primary that is too busy to answer the probe', async () => {
        const primary = startHub('primary', 1)
        const url = await startGateway()
        primary.healthDelayMs = 3_000
        await Bun.sleep(3_500)
        expect(await (await fetch(url, { keepalive: false })).text()).toBe('primary')
    })

    it('leaves a path that hangs for another one that answers', async () => {
        const first = startHub('first path', 1)
        startHub('second path', 1)
        const url = await startGateway()
        expect(await (await fetch(url, { keepalive: false })).text()).toBe('first path')
        first.healthDelayMs = 3_000
        await untilServedBy(url, 'second path')
    })

    it('answers 503 once the primary refuses connections', async () => {
        const primary = startHub('primary', 1)
        const url = await startGateway()
        await primary.server.stop(true)
        await Bun.sleep(1_300)
        expect((await fetch(url, { keepalive: false })).status).toBe(503)
    })
})
