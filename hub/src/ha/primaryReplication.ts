import type { HubStandbyState } from '@hapi/protocol/apiTypes'
import type { Coordinator, HeldLease } from './coordinator'
import type { PullRejection, PullRequest, PullResponse } from './protocol'
import type { ReplicationLog } from './replicationLog'

const PULL_LIMITS = { entries: 2_000, bytes: 8 * 1024 * 1024 }
/** Commits that nobody waits for reach the standby within this delay. */
const HEAD_POLL_INTERVAL_MS = 50
/** A standby this close to the end of the log may join the in-sync set. */
const JOIN_LAG_ENTRIES = 500
/** A connected standby is heard from at least every few seconds. */
const OFFLINE_AFTER_MS = 15_000

/** A write is on this node only, and it is not known whether it will survive a failover. */
export class WriteUnconfirmedError extends Error {
    constructor(cause: unknown) {
        super('The write could not be confirmed on the hub cluster', { cause })
        this.name = 'WriteUnconfirmedError'
    }
}

type Follower = {
    received: number
    /** Survives a promotion. Entries received past it may be dropped as an incomplete transaction. */
    applied: number
}

/**
 * Primary side of replication: serves entries to standbys and decides when a
 * write is confirmed.
 *
 * While a standby is listed in `inSync`, a write is confirmed only once that
 * standby has it on disk. If the standby stops answering, it is first removed
 * from `inSync` in etcd, so it can no longer be promoted, and only then are
 * writes confirmed without it.
 */
export class PrimaryReplication {
    private readonly followers = new Map<string, Follower>()
    private readonly contacts = new Map<string, { at: number; copying: boolean }>()
    private readonly waiting = new Set<() => void>()
    private readonly headPoll: ReturnType<typeof setInterval>
    private lastSeenHead = 0
    private inSync: string[]
    /** Nodes whose acknowledgement a write waits for. Always covers `inSync` in etcd. */
    private required: string[] = []
    private readonly joining = new Set<string>()
    /** One change at a time, so that `required` always covers what etcd allows. */
    private membershipChange: Promise<void> = Promise.resolve()
    private standbyRecorded = false
    private stopped = false

    constructor(private readonly options: {
        nodeId: string
        log: ReplicationLog
        coordinator: Coordinator
        lease: HeldLease
        ackTimeoutMs: number
        /** Throws once this node may no longer act as primary. */
        assertPrimary: () => void
    }) {
        this.inSync = [options.nodeId]
        this.headPoll = setInterval(() => this.notifyIfAdvanced(), HEAD_POLL_INTERVAL_MS)
    }

    /** Whether a standby is recorded as able to take over. */
    get replicated(): boolean {
        return this.standbyRecorded
    }

    /** Nodes that every write currently waits for. */
    get standbys(): readonly string[] {
        return this.required
    }

    /** Resolves once every change made so far is safe against losing this node. */
    async confirm(): Promise<void> {
        this.options.assertPrimary()
        const target = this.options.log.head().index
        if (!this.isAcknowledged(target)) {
            this.notifyIfAdvanced()
            const acknowledged = await this.waitUntil(() => this.isAcknowledged(target), this.options.ackTimeoutMs)
            if (!acknowledged) await this.dropLaggingStandbys(target)
        }
        // The lease may have run out while waiting.
        this.options.assertPrimary()
    }

    async pull(request: PullRequest): Promise<PullResponse | PullRejection> {
        const { log } = this.options
        if (request.schema !== log.schemaFingerprint()) return { error: 'schema' }
        if (request.logId !== log.logId || !log.contains(request)) return { error: 'diverged' }

        this.followers.set(request.nodeId, { received: request.index, applied: request.applied })
        this.recordContact(request.nodeId, false)
        this.wake()
        this.addCaughtUpStandby(request.nodeId, request.applied)

        await this.waitUntil(() => log.head().index > request.index || this.stopped, request.waitMs)
        return { entries: log.read(request.index, PULL_LIMITS), boundary: log.head().index }
    }

    recordContact(nodeId: string, copying: boolean): void {
        this.contacts.set(nodeId, { at: Date.now(), copying })
    }

    standbyStatus(nodeId: string): { state: HubStandbyState; lastSeenAt: number | null } {
        const contact = this.contacts.get(nodeId)
        if (!contact) return { state: 'offline', lastSeenAt: null }
        return { state: this.standbyState(nodeId, contact), lastSeenAt: contact.at }
    }

    private standbyState(nodeId: string, contact: { at: number; copying: boolean }): HubStandbyState {
        if (Date.now() - contact.at > OFFLINE_AFTER_MS) return 'offline'
        if (contact.copying) return 'copying'
        return this.inSync.includes(nodeId) ? 'synced' : 'catching-up'
    }

    /** After fencing: wait until `nodeId` holds the complete log. */
    async drainTo(nodeId: string, timeoutMs: number): Promise<boolean> {
        const target = this.options.log.head().index
        this.wake()
        return await this.waitUntil(() => this.appliedBy(nodeId) >= target, timeoutMs)
    }

    /** Lowest index a connected standby still needs. */
    oldestNeededIndex(): number {
        return Math.min(...[...this.followers.values()].map((follower) => follower.received), this.options.log.head().index)
    }

    stop(): void {
        this.stopped = true
        clearInterval(this.headPoll)
        this.wake()
    }

    private isAcknowledged(index: number): boolean {
        return this.required.every((nodeId) => this.appliedBy(nodeId) >= index)
    }

    private addCaughtUpStandby(nodeId: string, applied: number): void {
        if (this.required.includes(nodeId) || this.joining.has(nodeId)) return
        if (this.options.log.head().index - applied > JOIN_LAG_ENTRIES) return
        this.joining.add(nodeId)
        this.changeMembership(async () => {
            // From here on writes wait for this standby, so by the time etcd
            // says it may be promoted it cannot be missing a confirmed write.
            this.required = [...this.required, nodeId]
            const target = this.options.log.head().index
            if (!await this.waitUntil(() => this.appliedBy(nodeId) >= target, this.options.ackTimeoutMs)) {
                this.required = this.required.filter((member) => member !== nodeId)
                this.wake()
                return
            }
            // Recorded first: a failed request may still have taken effect.
            this.inSync = [...this.inSync.filter((member) => member !== nodeId), nodeId]
            await this.publishInSync(this.inSync)
        }).catch((error) => {
            console.error('[HA] Could not record the standby as in sync:', error)
        }).finally(() => this.joining.delete(nodeId))
    }

    private async dropLaggingStandbys(target: number): Promise<void> {
        try {
            await this.changeMembership(async () => {
                const kept = this.required.filter((nodeId) => this.appliedBy(nodeId) >= target)
                if (kept.length === this.required.length) return
                const members = this.inSync.filter((member) => member === this.options.nodeId || kept.includes(member))
                await this.publishInSync(members)
                this.inSync = members
                this.required = kept
                this.wake()
            })
        } catch (error) {
            throw new WriteUnconfirmedError(error)
        }
    }

    private async publishInSync(members: string[]): Promise<void> {
        await this.options.coordinator.updateAsPrimary(this.options.lease, (state) => ({ ...state, inSync: members }))
        this.standbyRecorded = members.length > 1
        console.log(`[HA] In-sync nodes: ${members.join(', ')}`)
    }

    private changeMembership(change: () => Promise<void>): Promise<void> {
        const result = this.membershipChange.catch(() => undefined).then(change)
        this.membershipChange = result
        return result
    }

    private appliedBy(nodeId: string): number {
        return this.followers.get(nodeId)?.applied ?? 0
    }
    private notifyIfAdvanced(): void {
        const head = this.options.log.head().index
        if (head === this.lastSeenHead) return
        this.lastSeenHead = head
        this.wake()
    }

    private wake(): void {
        for (const check of [...this.waiting]) check()
    }

    private waitUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
        if (condition()) return Promise.resolve(true)
        return new Promise((resolve) => {
            const finish = (result: boolean) => {
                clearTimeout(timeout)
                this.waiting.delete(check)
                resolve(result)
            }
            const check = () => {
                if (condition()) finish(true)
            }
            const timeout = setTimeout(() => finish(condition()), timeoutMs)
            this.waiting.add(check)
        })
    }
}
