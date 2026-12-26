import type { HaTlsMaterial } from './config'

export type EtcdValue = { value: string; modRevision: number }

export type EtcdCompare =
    | { key: string; absent: true }
    | { key: string; modRevision: number }

export type EtcdPut = { key: string; value: string; leaseId?: string }

type RangeResponse = { kvs?: Array<{ value?: string; mod_revision: string }> }

const encode = (text: string) => Buffer.from(text, 'utf8').toString('base64')
const decode = (base64: string | undefined) => Buffer.from(base64 ?? '', 'base64').toString('utf8')

/** The few etcd v3 calls a hub needs, over etcd's JSON gateway. */
export class EtcdClient {
    constructor(
        private readonly endpoints: string[],
        private readonly requestTimeoutMs: number,
        private readonly tls?: HaTlsMaterial
    ) {
    }

    async get(key: string): Promise<EtcdValue | null> {
        const response = await this.post<RangeResponse>('/v3/kv/range', { key: encode(key) })
        const entry = response.kvs?.[0]
        return entry ? { value: decode(entry.value), modRevision: Number(entry.mod_revision) } : null
    }

    /** Apply every put if every comparison holds. */
    async transaction(compare: EtcdCompare[], puts: EtcdPut[]): Promise<boolean> {
        const response = await this.post<{ succeeded?: boolean }>('/v3/kv/txn', {
            compare: compare.map((condition) => 'absent' in condition
                ? { key: encode(condition.key), target: 'CREATE', result: 'EQUAL', create_revision: '0' }
                : { key: encode(condition.key), target: 'MOD', result: 'EQUAL', mod_revision: String(condition.modRevision) }),
            success: puts.map((put) => ({
                request_put: { key: encode(put.key), value: encode(put.value), ...(put.leaseId ? { lease: put.leaseId } : {}) }
            }))
        })
        return response.succeeded === true
    }

    async grantLease(ttlMs: number): Promise<string> {
        const response = await this.post<{ ID: string }>('/v3/lease/grant', { TTL: Math.ceil(ttlMs / 1000) })
        return response.ID
    }

    /** False when the lease no longer exists. */
    async renewLease(leaseId: string): Promise<boolean> {
        const response = await this.post<{ result?: { TTL?: string } }>('/v3/lease/keepalive', { ID: leaseId })
        return Number(response.result?.TTL ?? 0) > 0
    }

    async revokeLease(leaseId: string): Promise<void> {
        await this.post('/v3/lease/revoke', { ID: leaseId })
    }

    private async post<T>(path: string, body: unknown): Promise<T> {
        let lastError: unknown
        for (const endpoint of this.endpoints) {
            try {
                const response = await fetch(new URL(path, endpoint), {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(this.requestTimeoutMs),
                    ...(this.tls ? { tls: this.tls } : {})
                })
                if (!response.ok) throw new Error(`etcd ${path} returned ${response.status}: ${await response.text()}`)
                return await response.json() as T
            } catch (error) {
                lastError = error
            }
        }
        throw lastError
    }
}
