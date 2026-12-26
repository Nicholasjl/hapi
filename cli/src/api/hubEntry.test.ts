import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Server } from '../../../hub/node_modules/socket.io'
import { io, type Socket } from 'socket.io-client'
import { configuration } from '@/configuration'
import { HubEntry } from './hubEntry'

type Entry = { url: string; port: number; received: string[]; connections: number; stop: () => Promise<void> }

/** One address of the hub. With `ready: false` it answers 502, like a gateway without a primary. */
async function startEntry(options: { port?: number; ready?: boolean } = {}): Promise<Entry> {
    const ready = options.ready ?? true
    const http: HttpServer = createServer((_request, response) => {
        response.statusCode = ready ? 200 : 502
        response.end('{}')
    })
    if (!ready) http.on('upgrade', (_request, socket) => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
    const sockets = ready ? new Server(http) : null
    const entry: Entry = { url: '', port: 0, received: [], connections: 0, stop: async () => {
        await sockets?.close()
        http.closeAllConnections()
        await new Promise<void>((resolve) => http.close(() => resolve()))
    } }
    sockets?.of('/cli').on('connection', (socket) => {
        entry.connections += 1
        socket.on('note', (text: string) => entry.received.push(text))
    })
    await new Promise<void>((resolve) => http.listen(options.port ?? 0, '127.0.0.1', resolve))
    entry.port = (http.address() as AddressInfo).port
    entry.url = `http://127.0.0.1:${entry.port}`
    return entry
}

describe('HubEntry', () => {
    const originalApiUrl = configuration.apiUrl
    const running: Entry[] = []
    let socket: Socket | null = null
    let hubEntry: HubEntry | null = null

    async function start(options?: Parameters<typeof startEntry>[0]): Promise<Entry> {
        const entry = await startEntry(options)
        running.push(entry)
        return entry
    }

    function connect(canInterrupt: () => boolean = () => true): Socket {
        hubEntry = new HubEntry(canInterrupt, 50)
        socket = io(`${hubEntry.url}/cli`, {
            transports: ['websocket'], autoConnect: false, reconnectionDelay: 20, reconnectionDelayMax: 40
        })
        hubEntry.attach(socket)
        return socket.connect()
    }

    beforeEach(() => configuration._setApiDirectUrl(undefined))

    afterEach(async () => {
        hubEntry?.close()
        socket?.disconnect()
        await Promise.all(running.splice(0).map((entry) => entry.stop().catch(() => undefined)))
        configuration._setApiUrl(originalApiUrl)
        configuration._setApiDirectUrl(undefined)
    })

    it('uses only the main address without a direct URL', async () => {
        const main = await start()
        configuration._setApiUrl(main.url)
        connect()
        await vi.waitFor(() => expect(main.connections).toBe(1))
        expect(hubEntry?.url).toBe(main.url)
    })

    it('prefers the direct URL', async () => {
        const main = await start()
        const direct = await start()
        configuration._setApiUrl(main.url)
        configuration._setApiDirectUrl(`${direct.url}/`)
        connect()
        await vi.waitFor(() => expect(direct.connections).toBe(1))
        expect(main.connections).toBe(0)
    })

    it('moves to the main address when the direct one goes away, keeps buffered events, and returns when idle', async () => {
        const main = await start()
        const direct = await start()
        configuration._setApiUrl(main.url)
        configuration._setApiDirectUrl(direct.url)
        let idle = false
        const client = connect(() => idle)
        await vi.waitFor(() => expect(direct.connections).toBe(1))

        await direct.stop()
        await vi.waitFor(() => expect(client.connected).toBe(false))
        client.emit('note', 'written while offline')
        await vi.waitFor(() => expect(main.received).toEqual(['written while offline']), { timeout: 5_000 })
        expect(hubEntry?.url).toBe(main.url)

        const restored = await start({ port: direct.port })
        await new Promise((resolve) => setTimeout(resolve, 300))
        expect(restored.connections).toBe(0)
        idle = true
        await vi.waitFor(() => expect(restored.connections).toBe(1), { timeout: 5_000 })
        client.emit('note', 'after return')
        await vi.waitFor(() => expect(restored.received).toEqual(['after return']))
    })

    it('waits on a direct URL that answers without a primary, then gives up on it', async () => {
        const main = await start()
        const direct = await start({ ready: false })
        configuration._setApiUrl(main.url)
        configuration._setApiDirectUrl(direct.url)
        let failures = 0
        const client = connect()
        client.on('connect_error', () => { failures += 1 })
        await vi.waitFor(() => expect(failures).toBeGreaterThanOrEqual(3), { timeout: 5_000 })
        expect(hubEntry?.url).toBe(direct.url)
        await vi.waitFor(() => expect(main.connections).toBe(1), { timeout: 5_000 })
        expect(failures).toBeGreaterThanOrEqual(8)
    })
})
