import type { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import type { HaConfig } from './config'
import { Coordinator } from './coordinator'
import { EtcdClient } from './etcdClient'
import { HaNode } from './haNode'
import { recordReplicatedFile } from './replicatedFiles'
import { FakeEtcd } from './testHelpers/fakeEtcd'

const SECRET = 'x'.repeat(40)

// Elections run on real leases of a few seconds.
setDefaultTimeout(20_000)

type Member = { node: HaNode; dataDir: string; demoted: string[] }

let directory: string
let etcd: FakeEtcd
let running: Member[]

beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'hapi-ha-node-'))
    etcd = new FakeEtcd()
    running = []
})

afterEach(async () => {
    for (const member of running) await stop(member)
    await etcd.stop()
    rmSync(directory, { recursive: true, force: true })
})

function start(nodeId: string, peers: HaConfig['peers'] = {}, overrides: Partial<HaConfig> = {}): Member {
    const dataDir = join(directory, nodeId)
    const demoted: string[] = []
    const node = HaNode.start({
        config: {
            clusterId: 'test',
            nodeId,
            nodeNames: { a: 'Deck' },
            secret: SECRET,
            listenHost: '127.0.0.1',
            listenPort: 0,
            peers,
            etcdEndpoints: [etcd.url],
            bootstrapNodeId: 'a',
            autoFailover: true,
            leaseTtlMs: 2_000,
            fenceAfterMs: 1_000,
            ackTimeoutMs: 300,
            ...overrides
        },
        dataDir,
        dbPath: join(dataDir, 'hapi.db'),
        openStore: (path) => new Store(path, { replication: true }),
        onDemoted: (reason) => demoted.push(reason)
    })
    const member = { node, dataDir, demoted }
    running.push(member)
    return member
}

async function stop(member: Member): Promise<void> {
    await member.node.stop()
    member.node.store.close()
    running = running.filter((other) => other !== member)
}

function addressOf({ node }: Member): string[] {
    return [`http://127.0.0.1:${node.port}`]
}

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 10_000
    while (!await condition()) {
        if (Date.now() > deadline) throw new Error('Condition was not met in time')
        await Bun.sleep(20)
    }
}

async function startPair(overrides: Partial<HaConfig> = {}): Promise<{ a: Member; b: Member }> {
    const a = start('a', {}, overrides)
    await a.node.waitUntilPrimary()
    const b = start('b', { a: addressOf(a) }, overrides)
    await untilInSync('b')
    return { a, b }
}

async function untilInSync(nodeId: string): Promise<void> {
    await until(async () => (await coordinator().view()).state!.inSync.includes(nodeId))
}

function addSession(member: Member, tag: string): void {
    member.node.store.sessions.getOrCreateSession(tag, {}, null, 'default')
}

function sessionTags(member: Member): string[] {
    return member.node.store.sessions.getSessions().map((session) => session.tag!).sort()
}

function coordinator(): Coordinator {
    return new Coordinator(new EtcdClient([etcd.url], 1_000), 'test', 'operator')
}

describe('HaNode', () => {
    it('runs three data nodes and keeps confirmed writes when the primary leaves', async () => {
        const peersOf: Record<string, HaConfig['peers']> = { a: {}, b: {}, c: {} }
        const a = start('a', peersOf.a)
        await a.node.waitUntilPrimary()
        const b = start('b', peersOf.b)
        const c = start('c', peersOf.c)
        const members: Record<string, Member> = { a, b, c }
        for (const [id, peers] of Object.entries(peersOf)) {
            for (const [otherId, other] of Object.entries(members)) {
                if (otherId !== id) peers[otherId] = addressOf(other)
            }
        }
        await untilInSync('b')
        await untilInSync('c')

        addSession(a, 'on-all-three')
        await a.node.confirm()
        expect(sessionTags(b)).toEqual(['on-all-three'])
        expect(sessionTags(c)).toEqual(['on-all-three'])

        await stop(a)
        await until(() => [b, c].some((member) => member.node.status().role === 'primary'))
        const [primary, standby] = b.node.status().role === 'primary' ? [b, c] : [c, b]
        await untilInSync(standby.node.status().nodeId)
        addSession(primary, 'after-failover')
        await primary.node.confirm()
        expect(sessionTags(standby)).toEqual(['after-failover', 'on-all-three'])
        expect(standby.node.status().role).toBe('standby')
    })

    it('stays replicated when one of two standbys is lost', async () => {
        const a = start('a')
        await a.node.waitUntilPrimary()
        const b = start('b', { a: addressOf(a) })
        const c = start('c', { a: addressOf(a) })
        await untilInSync('b')
        await untilInSync('c')

        await stop(c)
        addSession(a, 'without-c')
        await a.node.confirm()
        expect((await coordinator().view()).state!.inSync.sort()).toEqual(['a', 'b'])
        expect(a.node.status().replicated).toBe(true)
        expect(sessionTags(b)).toEqual(['without-c'])
    })

    it('reports the primary and the state of each standby', async () => {
        const now = Date.now
        const a = start('a', { b: ['http://127.0.0.1:1'] })
        await a.node.waitUntilPrimary()
        const primary = { id: 'a', name: 'Deck', role: 'primary' }
        expect(await a.node.describeCluster()).toEqual({
            autoFailover: true,
            nodes: [primary, { id: 'b', name: 'b', role: 'standby', state: 'offline', lastSeenAt: null }] as never,
            votes: { online: 1, total: 1 }
        })

        const snapshot = await fetch(`${addressOf(a)[0]}/ha/snapshot`, {
            headers: { authorization: `Bearer ${SECRET}`, 'x-ha-node': 'b' }
        })
        await snapshot.arrayBuffer()
        expect((await a.node.describeCluster()).nodes[1]).toMatchObject({ state: 'copying' })

        const b = start('b', { a: addressOf(a) })
        await untilInSync('b')
        await until(async () => {
            const standby = (await a.node.describeCluster()).nodes[1]!
            return standby.role === 'standby' && standby.state === 'synced'
        })

        await stop(b)
        try {
            Date.now = () => now() + 20_000
            expect((await a.node.describeCluster()).nodes[1]).toMatchObject({ state: 'offline', lastSeenAt: expect.any(Number) })
        } finally {
            Date.now = now
        }
    })

    it('reports arbiters and how many voting nodes are online', async () => {
        const a = start('a', { b: ['http://127.0.0.1:1'] }, { nodeNames: { a: 'Deck', c: 'Cloud' } })
        await a.node.waitUntilPrimary()
        etcd.otherMembers = { b: false, c: true }
        const cluster = await a.node.describeCluster()
        expect(cluster.nodes.map(({ role }) => role)).toEqual(['primary', 'standby', 'arbiter'])
        expect(cluster.nodes[2]).toEqual({ id: 'c', name: 'Cloud', role: 'arbiter', online: true })
        expect(cluster.votes).toEqual({ online: 2, total: 3 })

        etcd.unavailable = true
        expect((await a.node.describeCluster()).votes).toBeNull()
    })

    it('only lets the configured node start a new cluster', async () => {
        const b = start('b')
        await Bun.sleep(1_300)
        expect(b.node.status().role).toBe('standby')
    })

    it('copies database and files to a new standby and keeps both current', async () => {
        const a = start('a')
        writeFileSync(join(a.dataDir, 'hub-id.json'), '{"id":"original"}')
        await a.node.waitUntilPrimary()
        addSession(a, 'before-join')
        const b = start('b', { a: addressOf(a) })
        await untilInSync('b')

        addSession(a, 'after-join')
        writeFileSync(join(a.dataDir, 'jwt-secret.json'), '{"secret":"rotated"}')
        recordReplicatedFile(join(a.dataDir, 'jwt-secret.json'))
        await a.node.confirm()

        expect(sessionTags(b)).toEqual(['after-join', 'before-join'])
        expect(readFileSync(join(b.dataDir, 'hub-id.json'), 'utf8')).toBe('{"id":"original"}')
        expect(readFileSync(join(b.dataDir, 'jwt-secret.json'), 'utf8')).toBe('{"secret":"rotated"}')
        expect(() => addSession(b, 'on-standby')).toThrow('not the primary')
    })

    it('hands over with every write and promotes the standby', async () => {
        const { a, b } = await startPair({ autoFailover: false })
        let quiesced = false
        a.node.quiesce = async () => {
            addSession(a, 'written-while-stopping')
            quiesced = true
        }
        await coordinator().requestSwitchover('b')
        await b.node.waitUntilPrimary()

        expect(quiesced).toBe(true)
        expect(a.demoted).toEqual(['handed over to b'])
        expect(sessionTags(b)).toEqual(['written-while-stopping'])
        expect(b.node.term).toBe(2)
        expect(() => addSession(a, 'too-late')).toThrow('not the primary')
    })

    it('stops writing before the lease can pass to another node', async () => {
        const { a, b } = await startPair()
        etcd.unavailable = true
        await until(() => a.demoted.length > 0)
        expect(b.node.status().role).toBe('standby')
        expect(() => addSession(a, 'fenced')).toThrow('not the primary')
        await expect(a.node.confirm()).rejects.toThrow('no longer the primary')

        etcd.unavailable = false
        await b.node.waitUntilPrimary()
        expect(b.node.term).toBe(2)
    })

    it('does not elect a standby on its own when automatic failover is off', async () => {
        const { a, b } = await startPair({ autoFailover: false })
        await stop(a)
        await Bun.sleep(1_500)
        expect(b.node.status().role).toBe('standby')
        await coordinator().requestSwitchover('b')
        await b.node.waitUntilPrimary()
    })

    it('never promotes a standby that was dropped for missing writes', async () => {
        const { a, b } = await startPair()
        await stop(b)
        addSession(a, 'standby-missed-this')
        await a.node.confirm()
        await stop(a)

        const stale = start('b')
        await Bun.sleep(1_500)
        expect(stale.node.status().role).toBe('standby')
        await expect(coordinator().requestSwitchover('b')).rejects.toThrow('not in sync')
    })

    it('rebuilds a former primary that holds writes the cluster never confirmed', async () => {
        const { a, b } = await startPair()
        await stop(b)
        await stop(a)
        // Same state as a primary that crashed right after a local commit.
        const store = new Store(join(a.dataDir, 'hapi.db'), { replication: true })
        ;(store as unknown as { db: Database }).db.exec(`UPDATE temp.repl_mode SET mode = 'capture'`)
        store.sessions.getOrCreateSession('unconfirmed', {}, null, 'default')
        store.close()

        const successor = start('b')
        await successor.node.waitUntilPrimary()
        addSession(successor, 'confirmed')
        const returned = start('a', { b: addressOf(successor) })
        await untilInSync('a')

        expect(sessionTags(returned)).toEqual(['confirmed'])
        expect(existsSync(join(returned.dataDir, 'replaced-databases'))).toBe(true)
    })

    it('gives way when its disk is full', async () => {
        const { a, b } = await startPair()
        const db = (a.node.store as unknown as { db: Database }).db
        const { page_count: pages } = db.prepare('PRAGMA page_count').get() as { page_count: number }
        db.exec(`PRAGMA max_page_count = ${pages}`)
        expect(() => {
            for (let index = 0; index < 1_000; index += 1) a.node.store.replication!.appendChecksum(500)
        }).toThrow('full')

        await b.node.waitUntilPrimary()
        expect(a.demoted[0]).toStartWith('database is not writable')
        addSession(b, 'after-takeover')
        expect(sessionTags(b)).toContain('after-takeover')
    })

    it('answers only requests that carry the cluster secret', async () => {
        const a = start('a')
        const [url] = addressOf(a)
        expect((await fetch(`${url}/ha/status`)).status).toBe(401)
        const response = await fetch(`${url}/ha/status`, { headers: { authorization: `Bearer ${SECRET}` } })
        expect(await response.json()).toMatchObject({ nodeId: 'a' })
    })
})
