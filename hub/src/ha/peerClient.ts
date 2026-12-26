import { open, rm } from 'node:fs/promises'
import type { HaTlsMaterial } from './config'
import {
    FILES_PATH,
    NODE_ID_HEADER,
    PULL_PATH,
    SNAPSHOT_PATH,
    type PullRejection,
    type PullRequest,
    type PullResponse
} from './protocol'
import type { ReplicatedFile } from './replicationLog'

const CONNECT_MARGIN_MS = 5_000
const STALLED_TRANSFER_MS = 30_000

/** Requests to the replication endpoint of one other node. */
export class PeerClient {
    /** Address that answered last. */
    private preferred = 0

    constructor(
        private readonly urls: string[],
        private readonly nodeId: string,
        private readonly secret: string,
        private readonly tls?: HaTlsMaterial
    ) {
    }

    async pull(request: PullRequest, signal: AbortSignal): Promise<PullResponse | PullRejection> {
        const response = await this.request(PULL_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(request),
            signal: AbortSignal.any([signal, AbortSignal.timeout(request.waitMs + CONNECT_MARGIN_MS)])
        })
        return await response.json() as PullResponse | PullRejection
    }

    /** Download a database snapshot to `path`, flushed to disk. */
    async downloadSnapshot(path: string, signal: AbortSignal): Promise<void> {
        const stalled = new AbortController()
        let watchdog = setTimeout(() => stalled.abort(), STALLED_TRANSFER_MS)
        const file = await open(path, 'w', 0o600)
        try {
            const response = await this.request(SNAPSHOT_PATH, { signal: AbortSignal.any([signal, stalled.signal]) })
            const expectedSize = Number(response.headers.get('x-snapshot-size'))
            let received = 0
            for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
                clearTimeout(watchdog)
                watchdog = setTimeout(() => stalled.abort(), STALLED_TRANSFER_MS)
                await file.writeFile(chunk)
                received += chunk.length
            }
            if (received !== expectedSize) {
                throw new Error(`Snapshot is incomplete: ${received} of ${expectedSize} bytes`)
            }
            await file.sync()
        } catch (error) {
            await file.close()
            await rm(path, { force: true })
            throw error
        } finally {
            clearTimeout(watchdog)
        }
        await file.close()
    }

    async listFiles(signal: AbortSignal): Promise<string[]> {
        const response = await this.request(FILES_PATH, { signal: AbortSignal.any([signal, AbortSignal.timeout(STALLED_TRANSFER_MS)]) })
        return await response.json() as string[]
    }

    async readFile(path: string, signal: AbortSignal): Promise<ReplicatedFile> {
        const response = await this.request(`${FILES_PATH}?path=${encodeURIComponent(path)}`, {
            signal: AbortSignal.any([signal, AbortSignal.timeout(STALLED_TRANSFER_MS)])
        })
        return await response.json() as ReplicatedFile
    }

    private async request(path: string, init: RequestInit): Promise<Response> {
        let lastError: unknown
        for (let attempt = 0; attempt < this.urls.length; attempt += 1) {
            const index = (this.preferred + attempt) % this.urls.length
            try {
                const response = await fetch(new URL(path, this.urls[index]), {
                    ...init,
                    headers: {
                        ...init.headers as Record<string, string>,
                        authorization: `Bearer ${this.secret}`,
                        [NODE_ID_HEADER]: this.nodeId
                    },
                    ...(this.tls ? { tls: this.tls } : {})
                })
                if (!response.ok) throw new Error(`${path} returned ${response.status}`)
                this.preferred = index
                return response
            } catch (error) {
                if (init.signal?.aborted) throw error
                lastError = error
            }
        }
        throw lastError
    }
}
