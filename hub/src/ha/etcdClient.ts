import type { HaTlsMaterial } from './config'

export type EtcdValue = { value: string; modRevision: number }

export type EtcdCompare =
    | { key: string; absent: true }
    | { key: string; modRevision: number }

export type EtcdPut = { key: string; value: string; leaseId?: string }

export type EtcdMember = { name: string; online: boolean }

type RangeResponse = { kvs?: Array<{ value?: string; mod_revision: string }> }

type MemberListResponse = {
    header: { member_id: string }
    members: Array<{ ID: string; name?: string }>
}

const encode = (text: string) => Buffer.from(text, 'utf8').toString('base64')
const decode = (base64: string | undefined) => Buffer.from(base64 ?? '', 'base64').toString('utf8')

/** The few etcd v3 calls a hub needs, over etcd's JSON gateway. */
export class EtcdClient {
    private current = 0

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

    /** Every voting member, and whether the first reachable endpoint is connected to it. */
    async members(): Promise<EtcdMember[]> {
        return await this.fromAnyEndpoint(async (endpoint) => {
            const [list, metrics] = await Promise.all([
                this.request(endpoint, '/v3/cluster/member/list', {}).then((response) => response.json()) as Promise<MemberListResponse>,
                this.request(endpoint, '/metrics').then((response) => response.text())
            ])
            const connected = new Set(
                [...metrics.matchAll(/^etcd_network_active_peers\{.*Remote="([0-9a-f]+)".*\} [1-9]/gm)].map((match) => match[1])
            )
            return list.members.map((member) => ({
                name: member.name ?? '',
                online: member.ID === list.header.member_id || connected.has(BigInt(member.ID).toString(16))
            }))
        })
    }

    private async post<T>(path: string, body: unknown): Promise<T> {
        return await this.fromAnyEndpoint(async (endpoint) => await (await this.request(endpoint, path, body)).json() as T)
    }

    private async fromAnyEndpoint<T>(read: (endpoint: string) => Promise<T>): Promise<T> {
        let lastError: unknown
        // Start with the member that answered last. One that lost the etcd leader stays reachable but only times out.
        const first = this.current
        for (let offset = 0; offset < this.endpoints.length; offset += 1) {
            const position = (first + offset) % this.endpoints.length
            try {
                const result = await read(this.endpoints[position]!)
                this.current = position
                return result
            } catch (error) {
                lastError = error
            }
        }
        throw lastError
    }

    /** POST when there is a body, GET otherwise. */
    private async request(endpoint: string, path: string, body?: unknown): Promise<Response> {
        const response = await fetch(new URL(path, endpoint), {
            ...(body === undefined ? {} : {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body)
            }),
            signal: AbortSignal.timeout(this.requestTimeoutMs),
            ...(this.tls ? { tls: this.tls } : {})
        })
        if (!response.ok) throw new Error(`etcd ${path} returned ${response.status}: ${await response.text()}`)
        return response
    }
}
