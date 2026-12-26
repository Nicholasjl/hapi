import { z } from 'zod'
import type { EtcdClient } from './etcdClient'

/**
 * Cluster state kept in etcd.
 *
 * `lease` exists only while a primary holds it. `state` survives, and lists
 * the nodes that hold every confirmed write (`inSync`). Only those may be
 * promoted, so a promotion never loses a confirmed write.
 */
const clusterStateSchema = z.object({
    term: z.number().int(),
    lastPrimary: z.string(),
    inSync: z.array(z.string()),
    /** Node an operator asked to take over. */
    switchoverTo: z.string().nullable()
})

const leaseSchema = z.object({ nodeId: z.string(), term: z.number().int() })

export type ClusterState = z.infer<typeof clusterStateSchema>

export type ClusterView = {
    primary: { nodeId: string; term: number } | null
    state: ClusterState | null
    stateRevision: number | null
}

export class LeadershipLostError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'LeadershipLostError'
    }
}

export type HeldLease = { id: string; term: number; revision: number }

export class Coordinator {
    private readonly leaseKey: string
    private readonly stateKey: string

    constructor(
        private readonly etcd: EtcdClient,
        clusterId: string,
        private readonly nodeId: string
    ) {
        this.leaseKey = `/hapi/${clusterId}/lease`
        this.stateKey = `/hapi/${clusterId}/state`
    }

    async view(): Promise<ClusterView> {
        const [lease, state] = await Promise.all([this.etcd.get(this.leaseKey), this.etcd.get(this.stateKey)])
        return {
            primary: lease ? leaseSchema.parse(JSON.parse(lease.value)) : null,
            state: state ? clusterStateSchema.parse(JSON.parse(state.value)) : null,
            stateRevision: state?.modRevision ?? null
        }
    }

    /**
     * Try to become primary given a `view` in which no primary was present.
     * Null when another node changed the cluster state first.
     */
    async acquire(view: ClusterView, minimumTerm: number, ttlMs: number): Promise<HeldLease | null> {
        const term = Math.max(view.state?.term ?? 0, minimumTerm) + 1
        const leaseId = await this.etcd.grantLease(ttlMs)
        const state: ClusterState = { term, lastPrimary: this.nodeId, inSync: [this.nodeId], switchoverTo: null }
        const acquired = await this.etcd.transaction(
            [
                { key: this.leaseKey, absent: true },
                view.stateRevision === null
                    ? { key: this.stateKey, absent: true }
                    : { key: this.stateKey, modRevision: view.stateRevision }
            ],
            [
                { key: this.leaseKey, value: JSON.stringify({ nodeId: this.nodeId, term }), leaseId },
                { key: this.stateKey, value: JSON.stringify(state) }
            ]
        )
        const held = acquired ? await this.etcd.get(this.leaseKey) : null
        if (!held) {
            await this.etcd.revokeLease(leaseId).catch(() => undefined)
            return null
        }
        return { id: leaseId, term, revision: held.modRevision }
    }

    async renew(lease: HeldLease): Promise<void> {
        if (!await this.etcd.renewLease(lease.id)) throw new LeadershipLostError('Primary lease expired')
    }

    async release(lease: HeldLease): Promise<void> {
        await this.etcd.revokeLease(lease.id)
    }

    /** Change the shared state, only while `lease` is still held. */
    async updateAsPrimary(lease: HeldLease, change: (state: ClusterState) => ClusterState): Promise<ClusterState> {
        while (true) {
            const view = await this.view()
            if (view.primary?.nodeId !== this.nodeId || view.primary.term !== lease.term || !view.state) {
                throw new LeadershipLostError('Another node holds the primary lease')
            }
            const next = change(view.state)
            const updated = await this.etcd.transaction(
                [
                    { key: this.leaseKey, modRevision: lease.revision },
                    { key: this.stateKey, modRevision: view.stateRevision! }
                ],
                [{ key: this.stateKey, value: JSON.stringify(next) }]
            )
            if (updated) return next
        }
    }

    /** Ask the primary to hand over. Callable from any node. */
    async requestSwitchover(targetNodeId: string): Promise<void> {
        while (true) {
            const view = await this.view()
            if (!view.state) throw new Error('The cluster has not been started yet')
            if (view.primary?.nodeId === targetNodeId) throw new Error(`${targetNodeId} is already the primary`)
            if (!view.state.inSync.includes(targetNodeId)) {
                throw new Error(`${targetNodeId} is not in sync and cannot take over without losing data`)
            }
            const updated = await this.etcd.transaction(
                [{ key: this.stateKey, modRevision: view.stateRevision! }],
                [{ key: this.stateKey, value: JSON.stringify({ ...view.state, switchoverTo: targetNodeId }) }]
            )
            if (updated) return
        }
    }
}
