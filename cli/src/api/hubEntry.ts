import axios from 'axios'
import type { Socket } from 'socket.io-client'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'
import { buildHubRequestHeaders } from './hubExtraHeaders'

const PROBE_TIMEOUT_MS = 3_000
/** A dead host must not hold a direct attempt for socket.io's default 20 seconds. */
const DIRECT_CONNECT_TIMEOUT_MS = 5_000
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000
/** Outlasts a hub switchover: a direct entry that answers but has no primary yet is worth waiting for. */
export const DIRECT_FAILURE_LIMIT = 8
export const DIRECT_RETRY_MIN_MS = 60_000
const DIRECT_RETRY_MAX_MS = 30 * 60_000

type ProbeResult = 'ready' | 'not-ready' | 'unreachable'

async function probe(url: string): Promise<ProbeResult> {
    try {
        const response = await axios.get(`${url}/health`, {
            headers: buildHubRequestHeaders({}),
            timeout: PROBE_TIMEOUT_MS,
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            validateStatus: () => true
        })
        return response.status === 200 ? 'ready' : 'not-ready'
    } catch {
        return 'unreachable'
    }
}

/**
 * Chooses the address one session uses to reach the hub: the direct URL while
 * it works, HAPI_API_URL otherwise. Both must lead to the same hub.
 * `configuration.apiUrl` stays the hub's identity (caches, runtime records) and
 * never changes.
 *
 * The socket object is kept across a move, so its listeners, buffered events
 * and outbox carry over. Without a direct URL this class does nothing.
 */
export class HubEntry {
    private current = configuration.apiDirectUrl ?? configuration.apiUrl
    private directFailures = 0
    private directRetryDelay: number
    private directRetryTimer: ReturnType<typeof setTimeout> | null = null
    private choosing = false
    private closed = false

    /** @param canInterrupt whether a working connection may be dropped to return to the direct URL */
    constructor(
        private readonly canInterrupt: () => boolean,
        private readonly directRetryMinMs = DIRECT_RETRY_MIN_MS
    ) {
        this.directRetryDelay = directRetryMinMs
    }

    get url(): string {
        return this.current
    }

    attach(socket: Socket): void {
        const directUrl = configuration.apiDirectUrl
        if (!directUrl) return
        this.moveTo(socket, directUrl)
        socket.on('connect', () => this.onConnect(socket, directUrl))
        socket.on('connect_error', () => { void this.onConnectError(socket, directUrl) })
    }

    close(): void {
        this.closed = true
        if (this.directRetryTimer) clearTimeout(this.directRetryTimer)
        this.directRetryTimer = null
    }

    private onConnect(socket: Socket, directUrl: string): void {
        this.directFailures = 0
        if (this.current === directUrl) {
            this.directRetryDelay = this.directRetryMinMs
            return
        }
        this.scheduleReturn(socket, directUrl)
    }

    private async onConnectError(socket: Socket, directUrl: string): Promise<void> {
        if (this.current === directUrl) this.directFailures += 1
        if (this.choosing) return
        this.choosing = true
        try {
            const direct = await probe(directUrl)
            const directMayWork = direct !== 'unreachable' && this.directFailures < DIRECT_FAILURE_LIMIT
            if (this.current === directUrl && directMayWork) return
            const other = this.current === directUrl ? configuration.apiUrl : directUrl
            const otherReady = other === directUrl
                ? direct === 'ready' && directMayWork
                : await probe(other) === 'ready'
            if (otherReady && !this.closed && !socket.connected) this.moveTo(socket, other)
        } finally {
            this.choosing = false
        }
    }

    /** Takes effect the next time the socket opens a connection. */
    private moveTo(socket: Socket, url: string): void {
        if (url !== this.current) logger.debug(`[API] Hub entry ${this.current} -> ${url}`)
        this.current = url
        // The manager reads its address on every attempt but offers no public setter.
        const manager = socket.io as unknown as { uri: string }
        manager.uri = `${url}/cli`
        socket.io.timeout(url === configuration.apiUrl ? DEFAULT_CONNECT_TIMEOUT_MS : DIRECT_CONNECT_TIMEOUT_MS)
    }

    private scheduleReturn(socket: Socket, directUrl: string): void {
        if (this.directRetryTimer || this.closed) return
        this.directRetryTimer = setTimeout(() => {
            this.directRetryTimer = null
            void this.returnToDirect(socket, directUrl)
        }, this.directRetryDelay)
        this.directRetryTimer.unref?.()
    }

    private async returnToDirect(socket: Socket, directUrl: string): Promise<void> {
        // A dropped connection goes through onConnectError or schedules the return again once connected.
        if (!socket.connected || this.current === directUrl) return
        const ready = this.canInterrupt() && await probe(directUrl) === 'ready'
        if (this.closed || !socket.connected) return
        if (!ready || !this.canInterrupt()) {
            this.scheduleReturn(socket, directUrl)
            return
        }
        // Reset by a successful direct connection. An entry that only passes the probe is tried less and less often.
        this.directRetryDelay = Math.min(this.directRetryDelay * 2, DIRECT_RETRY_MAX_MS)
        this.moveTo(socket, directUrl)
        // Closing the transport, unlike socket.disconnect(), leaves automatic reconnection on.
        socket.io.engine.close()
    }
}
