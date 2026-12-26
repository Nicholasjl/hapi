type Entry = { value: string; revision: number; leaseId?: string }

type TransactionBody = {
    compare: Array<{ key: string; target: 'CREATE' | 'MOD'; mod_revision?: string }>
    success: Array<{ request_put: { key: string; value: string; lease?: string } }>
}

/** In-memory stand-in for the etcd JSON gateway calls that EtcdClient makes. */
export class FakeEtcd {
    private readonly entries = new Map<string, Entry>()
    private readonly leases = new Map<string, { ttlMs: number; expiresAt: number }>()
    private revision = 0
    private nextLease = 1
    /** Answers with an error while set, as a cluster without quorum does. */
    unavailable = false
    /** Voting members besides the one that answers, by whether it is connected to them. */
    otherMembers: Record<string, boolean> = {}
    /** Apply the next transaction, but lose its response. */
    dropNextTransactionResponse = false

    private readonly server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: async (request) => {
            if (this.unavailable) return new Response('no leader', { status: 503 })
            const path = new URL(request.url).pathname
            if (path === '/metrics') return new Response(this.metrics())
            this.expireLeases()
            return this.handle(path, await request.json())
        }
    })

    get url(): string {
        return `http://127.0.0.1:${this.server.port}`
    }

    async stop(): Promise<void> {
        await this.server.stop(true)
    }

    private handle(path: string, body: any): Response {
        if (path === '/v3/kv/range') {
            const entry = this.entries.get(body.key)
            return Response.json(entry ? { kvs: [{ value: entry.value, mod_revision: String(entry.revision) }] } : {})
        }
        if (path === '/v3/kv/txn') {
            const succeeded = this.transact(body)
            if (this.dropNextTransactionResponse) {
                this.dropNextTransactionResponse = false
                return new Response('response lost', { status: 503 })
            }
            return Response.json(succeeded ? { succeeded } : {})
        }
        if (path === '/v3/lease/grant') {
            const id = String(this.nextLease++)
            this.leases.set(id, { ttlMs: body.TTL * 1000, expiresAt: Date.now() + body.TTL * 1000 })
            return Response.json({ ID: id })
        }
        if (path === '/v3/lease/keepalive') {
            const lease = this.leases.get(body.ID)
            if (!lease) return Response.json({ result: {} })
            lease.expiresAt = Date.now() + lease.ttlMs
            return Response.json({ result: { TTL: String(lease.ttlMs / 1000) } })
        }
        if (path === '/v3/lease/revoke') {
            this.removeLease(body.ID)
            return Response.json({})
        }
        if (path === '/v3/cluster/member/list') {
            const others = Object.keys(this.otherMembers).map((name, position) => ({ ID: String(position + 11), name }))
            return Response.json({ header: { member_id: '10' }, members: [{ ID: '10', name: 'a' }, ...others] })
        }
        return new Response(null, { status: 404 })
    }

    private metrics(): string {
        return Object.values(this.otherMembers)
            .map((connected, position) => `etcd_network_active_peers{Local="a",Remote="${(position + 11).toString(16)}"} ${connected ? 1 : 0}\n`)
            .join('')
    }

    private transact(body: TransactionBody): boolean {
        const holds = body.compare.every((condition) => {
            const current = this.entries.get(condition.key)
            return condition.target === 'CREATE' ? !current : current?.revision === Number(condition.mod_revision)
        })
        if (!holds) return false
        this.revision += 1
        for (const { request_put: put } of body.success) {
            this.entries.set(put.key, { value: put.value, revision: this.revision, leaseId: put.lease })
        }
        return true
    }

    private expireLeases(): void {
        for (const [id, lease] of this.leases) {
            if (lease.expiresAt <= Date.now()) this.removeLease(id)
        }
    }

    private removeLease(id: string): void {
        this.leases.delete(id)
        for (const [key, entry] of this.entries) {
            if (entry.leaseId === id) this.entries.delete(key)
        }
    }
}
