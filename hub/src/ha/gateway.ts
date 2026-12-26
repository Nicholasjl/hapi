import { existsSync, readFileSync } from 'node:fs'
import { connect as connectTcp, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { connect as connectTls } from 'node:tls'
import { z } from 'zod'
import { readTlsMaterial, type HaTlsMaterial } from './config'

const PROBE_INTERVAL_MS = 1_000
const PROBE_TIMEOUT_MS = 2_000
const CONNECT_TIMEOUT_MS = 5_000

const gatewayConfigSchema = z.object({
    listenHost: z.string().default('127.0.0.1'),
    listenPort: z.number().int().min(0).max(65535),
    /** Every address of every hub in the cluster, in order of preference. */
    upstreams: z.array(z.url()).min(1),
    tls: z.object({
        certFile: z.string().min(1),
        keyFile: z.string().min(1),
        caFile: z.string().min(1)
    }).strict().optional()
}).strict()

export type GatewayConfig = z.infer<typeof gatewayConfigSchema>

export function loadGatewayConfig(dataDir: string): GatewayConfig {
    const path = join(dataDir, 'gateway.json')
    if (!existsSync(path)) throw new Error(`Missing ${path}`)
    const parsed = gatewayConfigSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    if (!parsed.success) throw new Error(`Invalid ${path}: ${z.prettifyError(parsed.error)}`)
    return parsed.data
}

type Route = { url: URL; term: number }

/** `timeout` says nothing about the hub: it may be busy or its link may be full. */
type ProbeResult = Route | 'timeout' | null

const UNAVAILABLE_BODY = JSON.stringify({ error: 'No primary hub is available', code: 'no_primary' })
const UNAVAILABLE_RESPONSE = [
    'HTTP/1.1 503 Service Unavailable',
    'Content-Type: application/json',
    `Content-Length: ${UNAVAILABLE_BODY.length}`,
    'Retry-After: 2',
    'Cache-Control: no-store',
    'Connection: close',
    '',
    UNAVAILABLE_BODY
].join('\r\n')

/**
 * One stable local address for a hub cluster. Forwards connections byte for
 * byte to the primary, so HTTP, SSE and WebSocket all pass unchanged.
 *
 * Only a primary serves `/health` with a `clusterTerm`. The highest term wins,
 * and when it rises every open connection to the replaced hub is cut.
 *
 * A primary that is slow to answer keeps its route. This is safe because hubs
 * without the lease refuse to serve, whatever the gateway sends them.
 */
export class HubGateway {
    private readonly tls: HaTlsMaterial | undefined
    private readonly connections = new Set<Socket>()
    private readonly server: Server
    private route: Route | null = null
    private highestTerm = 0
    private stopped = false

    private constructor(private readonly config: GatewayConfig) {
        this.tls = readTlsMaterial(config.tls)
        this.server = createServer({ allowHalfOpen: true }, (client) => this.accept(client))
    }

    static async start(config: GatewayConfig): Promise<HubGateway> {
        const gateway = new HubGateway(config)
        await gateway.refreshRoute()
        await new Promise<void>((resolve, reject) => {
            gateway.server.once('error', reject)
            gateway.server.listen(config.listenPort, config.listenHost, resolve)
        })
        void gateway.keepRouteFresh()
        return gateway
    }

    get port(): number {
        return (this.server.address() as AddressInfo).port
    }

    async stop(): Promise<void> {
        this.stopped = true
        this.dropConnections()
        await new Promise<void>((resolve) => this.server.close(() => resolve()))
    }

    private async keepRouteFresh(): Promise<void> {
        while (!this.stopped) {
            await Bun.sleep(PROBE_INTERVAL_MS)
            await this.refreshRoute()
        }
    }

    private async refreshRoute(): Promise<void> {
        const results = await Promise.all(this.config.upstreams.map((url) => this.probe(new URL(url))))
        const routes = results.filter((result) => result !== null && result !== 'timeout')
        const current = this.config.upstreams.findIndex((url) => new URL(url).href === this.route?.url.href)
        if (routes.length === 0 && results[current] === 'timeout') return
        // Stable sort: among paths to the same primary the configured order decides.
        const best = routes.sort((left, right) => right.term - left.term)[0] ?? null
        if (best && best.term < this.highestTerm) {
            // Only a replaced primary answered.
            this.route = null
            return
        }
        if (best && best.term > this.highestTerm) {
            this.highestTerm = best.term
            this.dropConnections()
        }
        if (best?.url.href !== this.route?.url.href) {
            console.log(best ? `[Gateway] Primary: ${best.url.origin}, term ${best.term}` : '[Gateway] No primary hub is reachable')
        }
        this.route = best
    }

    private async probe(url: URL): Promise<ProbeResult> {
        try {
            const response = await fetch(new URL('/health', url), {
                signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
                ...(this.tls ? { tls: this.tls } : {})
            })
            const health = await response.json() as { clusterTerm?: unknown }
            return typeof health.clusterTerm === 'number' ? { url, term: health.clusterTerm } : null
        } catch (error) {
            return error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : null
        }
    }

    private accept(client: Socket): void {
        client.on('error', () => client.destroy())
        const { route } = this
        if (!route) {
            client.once('data', () => client.end(UNAVAILABLE_RESPONSE))
            return
        }
        const upstream = this.connectTo(route.url)
        this.track(client)
        this.track(upstream)

        let connected = false
        const timeout = setTimeout(() => upstream.destroy(new Error('Connect timeout')), CONNECT_TIMEOUT_MS)
        upstream.once(route.url.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
            connected = true
            clearTimeout(timeout)
            client.pipe(upstream)
            upstream.pipe(client)
        })
        upstream.on('error', () => {
            if (connected) client.destroy()
            else client.end(UNAVAILABLE_RESPONSE)
        })
        upstream.on('close', () => {
            clearTimeout(timeout)
            if (connected) client.destroySoon()
        })
        client.on('close', () => upstream.destroy())
    }

    private connectTo(url: URL): Socket {
        const secure = url.protocol === 'https:'
        const options = { host: url.hostname, port: Number(url.port) || (secure ? 443 : 80) }
        return secure
            ? connectTls({ ...options, servername: url.hostname, ALPNProtocols: ['http/1.1'], ...this.tls })
            : connectTcp(options)
    }

    private track(socket: Socket): void {
        socket.setNoDelay(true)
        this.connections.add(socket)
        socket.once('close', () => this.connections.delete(socket))
    }

    private dropConnections(): void {
        for (const socket of this.connections) socket.destroy()
    }
}

export async function runGateway(dataDir: string): Promise<void> {
    const gateway = await HubGateway.start(loadGatewayConfig(dataDir))
    console.log(`[Gateway] Listening on port ${gateway.port}`)
    await new Promise<void>((resolve) => {
        process.once('SIGINT', resolve)
        process.once('SIGTERM', resolve)
    })
    await gateway.stop()
}
