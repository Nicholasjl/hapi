import type { HubClusterNode, HubClusterResponse } from '@hapi/protocol/apiTypes'
import type { Server } from 'bun'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Store } from '../store'
import { constantTimeEquals } from '../utils/crypto'
import { readTlsMaterial, type HaConfig, type HaTlsMaterial } from './config'
import { Coordinator, LeadershipLostError, type ClusterView, type HeldLease } from './coordinator'
import type { DatabaseSnapshotSource } from './databaseSnapshot'
import { EtcdClient } from './etcdClient'
import { PeerClient } from './peerClient'
import { PrimaryReplication } from './primaryReplication'
import {
    FILES_PATH,
    NODE_ID_HEADER,
    PULL_PATH,
    pullRequestSchema,
    SNAPSHOT_PATH,
    STATUS_PATH,
    type HaStatus,
    type PullRejection
} from './protocol'
import {
    applyReplicatedFile,
    listReplicatedFiles,
    readReplicatedFile,
    setReplicatedFileRecorder
} from './replicatedFiles'
import { ReplicationDivergedError, type ReplicationLog } from './replicationLog'

const VIEW_INTERVAL_MS = 1_000
const RETRY_DELAY_MS = 1_000
const PULL_WAIT_MS = 5_000
const CHECKSUM_INTERVAL_MS = 5_000
const CHECKSUM_ROWS = 500
const TRIM_INTERVAL_MS = 10_000
/** Entries kept so that a standby can resume after a short absence. */
const RETAINED_ENTRIES = 20_000
/** Beyond this a standby that is still behind rebuilds from a snapshot. */
const MAX_RETAINED_ENTRIES = 200_000
const SWITCHOVER_DRAIN_MS = 10_000
/** How long other nodes leave the primary role to the requested switchover target. */
const SWITCHOVER_RESERVATION_MS = 30_000

export type HaNodeOptions = {
    config: HaConfig
    dataDir: string
    dbPath: string
    openStore: (dbPath: string) => Store
    /** The node stopped being primary. The process must exit and start again as a standby. */
    onDemoted: (reason: string) => void
}

type PrimaryRole = {
    lease: HeldLease
    replication: PrimaryReplication
    timers: Array<ReturnType<typeof setInterval>>
}

/**
 * One hub of a cluster. Starts as a standby that follows the primary, and
 * resolves {@link waitUntilPrimary} once this node holds the primary lease.
 */
export class HaNode {
    private readonly config: HaConfig
    private readonly etcd: EtcdClient
    private readonly coordinator: Coordinator
    private readonly tls: HaTlsMaterial | undefined
    private readonly stopping = new AbortController()
    private readonly becamePrimary = Promise.withResolvers<void>()
    private server: Server<undefined> | null = null
    private primary: PrimaryRole | null = null
    private snapshotSource: DatabaseSnapshotSource | null = null
    private view: ClusterView | null = null
    private vacantSince: number | null = null
    private healthy: boolean
    private demoted = false
    /** Stops everything that writes on behalf of clients. Set by the hub once it serves them. */
    quiesce: (() => Promise<void>) | null = null
    /** Both clocks: the monotonic one stops during suspend, the wall clock can be set. */
    private renewedAt = { monotonic: 0, wall: 0 }

    private constructor(private readonly options: HaNodeOptions, public store: Store) {
        this.config = options.config
        this.tls = readTlsMaterial(options.config.tls)
        this.etcd = new EtcdClient(options.config.etcdEndpoints, options.config.leaseTtlMs / 5, this.tls)
        this.coordinator = new Coordinator(this.etcd, options.config.clusterId, options.config.nodeId)
        this.healthy = this.log.logId !== null
    }

    static start(options: HaNodeOptions): HaNode {
        const node = new HaNode(options, options.openStore(options.dbPath))
        node.log.fileSink = (file) => applyReplicatedFile(options.dataDir, file)
        node.server = Bun.serve({
            hostname: options.config.listenHost,
            port: options.config.listenPort,
            idleTimeout: 60,
            ...(node.tls ? { tls: { ...node.tls, requestCert: true, rejectUnauthorized: true } } : {}),
            fetch: (request) => node.handleRequest(request)
        })
        void node.runElection()
        void node.runFollower()
        return node
    }

    get port(): number {
        return this.server!.port!
    }

    get clusterId(): string {
        return this.config.clusterId
    }

    get term(): number {
        return this.primary?.lease.term ?? this.log.term
    }

    status(): HaStatus {
        return {
            nodeId: this.config.nodeId,
            role: this.primary ? 'primary' : 'standby',
            term: this.term,
            index: this.log.applied().index,
            healthy: this.healthy,
            replicated: this.primary?.replication.replicated ?? false
        }
    }

    waitUntilPrimary(): Promise<void> {
        return this.becamePrimary.promise
    }

    /** The cluster as users see it. Only the primary serves users, so only it can answer. */
    async describeCluster(): Promise<NonNullable<HubClusterResponse['cluster']>> {
        const { nodeId, nodeNames, peers, autoFailover } = this.config
        const voters = await this.etcd.members().catch(() => null)
        if (!this.primary) throw new LeadershipLostError('This hub is not the primary')
        const { replication } = this.primary
        const standbys = Object.keys(peers).map((id): HubClusterNode => ({
            id,
            name: nodeNames[id] ?? id,
            role: 'standby',
            ...replication.standbyStatus(id)
        }))
        // A data node runs its etcd member under its own node id.
        const arbiters = (voters ?? [])
            .filter(({ name }) => name !== nodeId && !(name in peers))
            .map(({ name, online }): HubClusterNode => ({ id: name, name: nodeNames[name] ?? name, role: 'arbiter', online }))
        return {
            autoFailover,
            nodes: [{ id: nodeId, name: nodeNames[nodeId] ?? nodeId, role: 'primary' }, ...standbys, ...arbiters],
            votes: voters && { online: voters.filter(({ online }) => online).length, total: voters.length }
        }
    }

    /** Resolves once everything written so far survives the loss of this node. */
    async confirm(): Promise<void> {
        if (!this.primary) throw new LeadershipLostError('This hub is not the primary')
        await this.primary.replication.confirm()
    }

    /** Hand the primary role back so a standby can take over at once. */
    async stop(): Promise<void> {
        this.stopping.abort()
        const role = this.primary
        if (role && !this.demoted) {
            this.log.fence()
            const [standby] = role.replication.standbys
            if (standby) await role.replication.drainTo(standby, SWITCHOVER_DRAIN_MS)
            this.endPrimaryRole()
            await this.coordinator.release(role.lease).catch(() => undefined)
        }
        await this.server?.stop(true)
    }

    private get log(): ReplicationLog {
        return this.store.replication!
    }

    // Election

    private async runElection(): Promise<void> {
        while (!this.stopping.signal.aborted) {
            try {
                this.view = await this.coordinator.view()
                if (this.primary) await this.continueAsPrimary(this.view)
                else await this.considerPromotion(this.view)
            } catch (error) {
                if (error instanceof LeadershipLostError) this.demote(error.message)
                else console.error('[HA] Coordination failed:', error instanceof Error ? error.message : error)
            }
            await this.delay(VIEW_INTERVAL_MS)
        }
    }

    private async considerPromotion(view: ClusterView): Promise<void> {
        if (view.primary) {
            this.vacantSince = null
            return
        }
        this.vacantSince ??= performance.now()
        if (!this.mayBecomePrimary(view)) return

        // Winning the lease with a broken disk would leave the cluster without a primary.
        this.log.assertWritable()
        const attemptedAt = this.now()
        const lease = await this.coordinator.acquire(view, this.log.term, this.config.leaseTtlMs)
        if (!lease) return
        this.renewedAt = attemptedAt
        this.becomePrimary(lease)
    }

    private mayBecomePrimary({ state }: ClusterView): boolean {
        const { nodeId } = this.config
        if (!state) return nodeId === this.config.bootstrapNodeId
        if (!this.healthy || !state.inSync.includes(nodeId)) return false
        if (state.switchoverTo === nodeId) return true
        const reserved = state.switchoverTo !== null
            && performance.now() - this.vacantSince! < SWITCHOVER_RESERVATION_MS
        if (reserved) return false
        return this.config.autoFailover || state.lastPrimary === nodeId
    }

    private becomePrimary(lease: HeldLease): void {
        this.log.promote(lease.term)
        this.healthy = true
        this.snapshotSource = this.log.createSnapshotSource(this.options.dbPath)
        setReplicatedFileRecorder({ dataDir: this.options.dataDir, append: (file) => this.log.appendFile(file) })
        const replication = new PrimaryReplication({
            nodeId: this.config.nodeId,
            log: this.log,
            coordinator: this.coordinator,
            lease,
            ackTimeoutMs: this.config.ackTimeoutMs,
            assertPrimary: () => this.assertPrimary()
        })
        this.primary = {
            lease,
            replication,
            timers: [
                setInterval(() => void this.renewLease(lease), Math.floor(this.config.fenceAfterMs / 5)),
                setInterval(() => this.checkLeaseDeadline(), 250),
                setInterval(() => this.probeStorage(), CHECKSUM_INTERVAL_MS),
                setInterval(() => this.trimLog(replication), TRIM_INTERVAL_MS)
            ]
        }
        console.log(`[HA] ${this.config.nodeId} is primary for term ${lease.term}`)
        this.becamePrimary.resolve()
    }

    private async continueAsPrimary(view: ClusterView): Promise<void> {
        const { lease, replication } = this.primary!
        if (view.primary?.nodeId !== this.config.nodeId || view.primary.term !== lease.term) {
            throw new LeadershipLostError('Another node holds the primary lease')
        }
        const target = view.state?.switchoverTo
        if (!target || target === this.config.nodeId) return

        console.log(`[HA] Handing over to ${target}`)
        await this.quiesce?.()
        this.log.fence()
        const caughtUp = await replication.drainTo(target, SWITCHOVER_DRAIN_MS)
        if (!caughtUp) {
            // This node restarts and takes the role back.
            await this.coordinator.updateAsPrimary(lease, (state) => ({ ...state, switchoverTo: null }))
        }
        await this.coordinator.release(lease)
        this.demote(caughtUp ? `handed over to ${target}` : `${target} did not catch up, switchover cancelled`)
    }

    private async renewLease(lease: HeldLease): Promise<void> {
        const startedAt = this.now()
        try {
            await this.coordinator.renew(lease)
            this.renewedAt = startedAt
        } catch (error) {
            if (error instanceof LeadershipLostError) this.demote(error.message)
            else console.error('[HA] Lease renewal failed:', error instanceof Error ? error.message : error)
        }
    }

    private now(): { monotonic: number; wall: number } {
        return { monotonic: performance.now(), wall: Date.now() }
    }

    private assertPrimary(): void {
        if (!this.primary) throw new LeadershipLostError('This hub is not the primary')
        this.checkLeaseDeadline()
        if (this.demoted) throw new LeadershipLostError('This hub is no longer the primary')
    }

    private checkLeaseDeadline(): void {
        const now = this.now()
        const elapsed = Math.max(now.monotonic - this.renewedAt.monotonic, now.wall - this.renewedAt.wall)
        if (elapsed > this.config.fenceAfterMs) this.demote(`lease not renewed for ${Math.round(elapsed)} ms`)
    }

    /** A primary that cannot write must give way, so the checksum doubles as a write probe. */
    private probeStorage(): void {
        if (this.log.mode !== 'capture') return
        try {
            this.log.appendChecksum(CHECKSUM_ROWS)
        } catch (error) {
            const { lease } = this.primary!
            this.demote(`database is not writable: ${error instanceof Error ? error.message : String(error)}`)
            void this.coordinator.release(lease).catch(() => undefined)
        }
    }

    private trimLog(replication: PrimaryReplication): void {
        if (this.log.mode !== 'capture') return
        const head = this.log.head().index
        const wanted = Math.min(replication.oldestNeededIndex(), head - RETAINED_ENTRIES)
        this.log.trimBefore(Math.max(wanted, head - MAX_RETAINED_ENTRIES))
    }
    private demote(reason: string): void {
        if (this.demoted) return
        this.demoted = true
        this.log.fence()
        this.endPrimaryRole()
        console.error(`[HA] ${this.config.nodeId} stopped being primary: ${reason}`)
        this.options.onDemoted(reason)
    }

    private endPrimaryRole(): void {
        setReplicatedFileRecorder(null)
        for (const timer of this.primary?.timers ?? []) clearInterval(timer)
        this.primary?.replication.stop()
    }

    // Following

    private async runFollower(): Promise<void> {
        let reported: string | null = null
        while (!this.stopping.signal.aborted && !this.primary) {
            const primaryNodeId = this.view?.primary?.nodeId
            const urls = primaryNodeId ? this.config.peers[primaryNodeId] : undefined
            if (!urls) {
                await this.delay(RETRY_DELAY_MS)
                continue
            }
            try {
                await this.follow(new PeerClient(urls, this.config.nodeId, this.config.secret, this.tls), primaryNodeId!)
            } catch (error) {
                if (this.stopping.signal.aborted) return
                // Retried every second: an unreachable primary is reported once.
                const problem = `Following ${primaryNodeId} failed: ${error instanceof Error ? error.message : String(error)}`
                if (problem !== reported) console.error(`[HA] ${problem}`)
                reported = problem
                await this.delay(RETRY_DELAY_MS)
            }
        }
    }

    private async follow(peer: PeerClient, primaryNodeId: string): Promise<void> {
        if (!this.healthy) await this.rebuildFrom(peer)
        while (!this.stopping.signal.aborted && !this.primary && this.view?.primary?.nodeId === primaryNodeId) {
            const head = this.log.head()
            const response = await peer.pull({
                nodeId: this.config.nodeId,
                logId: this.log.logId!,
                schema: this.log.schemaFingerprint(),
                index: head.index,
                term: head.term,
                applied: this.log.applied().index,
                waitMs: PULL_WAIT_MS
            }, this.stopping.signal)
            // A promotion may have happened while the request was pending.
            if (this.primary) return
            if ('error' in response) {
                if (response.error === 'diverged') this.healthy = false
                throw new Error(`replication was refused: ${response.error}`)
            }
            try {
                this.log.receive(response.entries, response.boundary)
                this.log.trimBefore(this.log.applied().index - RETAINED_ENTRIES)
            } catch (error) {
                if (error instanceof ReplicationDivergedError) this.healthy = false
                throw error
            }
        }
    }

    /** Replace the local database with a copy of the primary's. The old one is kept for inspection. */
    private async rebuildFrom(peer: PeerClient): Promise<void> {
        const { dataDir, dbPath } = this.options
        console.log('[HA] Rebuilding this standby from the primary')
        const incomingPath = `${dbPath}.incoming`
        await peer.downloadSnapshot(incomingPath, this.stopping.signal)
        // Listed after the snapshot: later changes are in the log that follows it.
        const files = await Promise.all((await peer.listFiles(this.stopping.signal))
            .map((path) => peer.readFile(path, this.stopping.signal)))

        this.store.close()
        this.keepPreviousDatabase()
        renameSync(incomingPath, dbPath)
        this.store = this.options.openStore(dbPath)
        this.log.fileSink = (file) => applyReplicatedFile(dataDir, file)
        for (const file of files) applyReplicatedFile(dataDir, file)
        this.healthy = this.log.logId !== null
    }

    /** Keeps the most recent replaced database only. */
    private keepPreviousDatabase(): void {
        const { dbPath } = this.options
        const directory = join(dirname(dbPath), 'replaced-databases')
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        for (const name of readdirSync(directory)) rmSync(join(directory, name))
        const stamp = new Date().toISOString().replaceAll(':', '-')
        for (const suffix of ['', '-wal', '-shm']) {
            if (existsSync(dbPath + suffix)) renameSync(dbPath + suffix, join(directory, `${stamp}.db${suffix}`))
        }
    }

    // Replication endpoint

    private async handleRequest(request: Request): Promise<Response> {
        const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
        if (!constantTimeEquals(token, this.config.secret)) return new Response(null, { status: 401 })

        const url = new URL(request.url)
        if (url.pathname === STATUS_PATH) return Response.json(this.status())
        const role = this.primary
        if (!role || !this.snapshotSource) {
            if (url.pathname === PULL_PATH) return Response.json({ error: 'not-primary' } satisfies PullRejection)
            return new Response(null, { status: 409 })
        }
        if (url.pathname === PULL_PATH && request.method === 'POST') {
            const parsed = pullRequestSchema.safeParse(await request.json())
            if (!parsed.success) return new Response(null, { status: 400 })
            return Response.json(await role.replication.pull(parsed.data))
        }
        if (url.pathname === SNAPSHOT_PATH) {
            const standbyId = request.headers.get(NODE_ID_HEADER)
            const { size, body } = this.snapshotSource.stream(() => {
                if (standbyId) role.replication.recordContact(standbyId, true)
            })
            return new Response(body, { headers: { 'x-snapshot-size': String(size) } })
        }
        if (url.pathname === FILES_PATH) {
            const path = url.searchParams.get('path')
            return Response.json(path === null
                ? listReplicatedFiles(this.options.dataDir)
                : readReplicatedFile(this.options.dataDir, path))
        }
        return new Response(null, { status: 404 })
    }

    private delay(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const finish = () => {
                clearTimeout(timeout)
                this.stopping.signal.removeEventListener('abort', finish)
                resolve()
            }
            const timeout = setTimeout(finish, ms)
            this.stopping.signal.addEventListener('abort', finish)
        })
    }
}
