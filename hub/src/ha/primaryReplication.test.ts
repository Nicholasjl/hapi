import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { Coordinator, LeadershipLostError, type HeldLease } from './coordinator'
import { EtcdClient } from './etcdClient'
import { PrimaryReplication, WriteUnconfirmedError } from './primaryReplication'
import { FakeEtcd } from './testHelpers/fakeEtcd'

const ACK_TIMEOUT_MS = 150

let directory: string
let store: Store
let etcd: FakeEtcd
let coordinator: Coordinator
let lease: HeldLease
let replication: PrimaryReplication
let leading: boolean

beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'hapi-primary-'))
    store = new Store(join(directory, 'hapi.db'), { replication: true })
    store.replication!.promote(1)
    etcd = new FakeEtcd()
    coordinator = new Coordinator(new EtcdClient([etcd.url], 1_000), 'test', 'a')
    lease = (await coordinator.acquire(await coordinator.view(), 0, 60_000))!
    leading = true
    replication = new PrimaryReplication({
        nodeId: 'a',
        log: store.replication!,
        coordinator,
        lease,
        ackTimeoutMs: ACK_TIMEOUT_MS,
        assertPrimary: () => {
            if (!leading) throw new LeadershipLostError('lease ran out')
        }
    })
})

afterEach(async () => {
    replication.stop()
    store.close()
    await etcd.stop()
    rmSync(directory, { recursive: true, force: true })
})

function write(tag: string): number {
    store.sessions.getOrCreateSession(tag, {}, null, 'default')
    return store.replication!.head().index
}

/** What a standby sends after it received up to `index` and applied up to `applied`. */
async function report(index: number, applied = index): Promise<void> {
    const log = store.replication!
    const term = log.read(index - 1, { entries: 1, bytes: 1 })[0]!.term
    const response = await replication.pull({
        nodeId: 'b', logId: log.logId!, schema: log.schemaFingerprint(), index, term, applied, waitMs: 0
    })
    expect(response).not.toHaveProperty('error')
}

async function inSync(): Promise<string[]> {
    return (await coordinator.view()).state!.inSync
}

async function joinStandby(): Promise<void> {
    await report(store.replication!.head().index)
    while (!(await inSync()).includes('b')) await Bun.sleep(5)
}

async function isPending(promise: Promise<unknown>): Promise<boolean> {
    return await Promise.race([promise.then(() => false), Bun.sleep(40).then(() => true)])
}

describe('PrimaryReplication', () => {
    it('confirms alone until a standby has caught up', async () => {
        write('alone')
        await replication.confirm()
        expect(replication.replicated).toBe(false)
        await joinStandby()
        expect(replication.replicated).toBe(true)
    })

    it('does not count entries the standby received but has not applied', async () => {
        await joinStandby()
        const before = store.replication!.head().index
        const head = write('half-received')
        const confirmed = replication.confirm()
        await report(head, before)
        expect(await isPending(confirmed)).toBe(true)
        await report(head)
        await confirmed
        expect(await inSync()).toEqual(['a', 'b'])
    })

    it('removes a silent standby from the promotable nodes before confirming without it', async () => {
        await joinStandby()
        write('standby-gone')
        await replication.confirm()
        expect(await inSync()).toEqual(['a'])
        expect(replication.replicated).toBe(false)

        await joinStandby()
        expect(replication.replicated).toBe(true)
    })

    it('refuses to confirm when the standby cannot be removed', async () => {
        await joinStandby()
        write('no-quorum')
        etcd.unavailable = true
        await expect(replication.confirm()).rejects.toBeInstanceOf(WriteUnconfirmedError)
        expect(replication.replicated).toBe(true)

        etcd.unavailable = false
        await replication.confirm()
        expect(await inSync()).toEqual(['a'])
    })

    it('keeps waiting for a standby whose admission had an unknown outcome', async () => {
        etcd.dropNextTransactionResponse = true
        await joinStandby()
        // The change took effect although the primary saw an error, so `b` may be promoted.
        await Bun.sleep(20)
        expect(replication.standbys).toEqual(['b'])
        write('after-lost-response')
        await replication.confirm()
        expect(await inSync()).toEqual(['a'])
    })

    it('does not confirm a write once the lease ran out while waiting', async () => {
        await joinStandby()
        const head = write('late')
        const outcome = replication.confirm().catch((error: unknown) => error)
        leading = false
        await report(head)
        expect(await outcome).toBeInstanceOf(LeadershipLostError)
    })

    it('refuses a standby with another history or table layout', async () => {
        const log = store.replication!
        const { index, term } = log.head()
        const request = { nodeId: 'b', logId: log.logId!, schema: log.schemaFingerprint(), index, term, applied: index, waitMs: 0 }
        expect(await replication.pull({ ...request, schema: 'other' })).toEqual({ error: 'schema' })
        expect(await replication.pull({ ...request, logId: 'other' })).toEqual({ error: 'diverged' })
        expect(await replication.pull({ ...request, term: term + 1 })).toEqual({ error: 'diverged' })
        expect(await inSync()).toEqual(['a'])
    })
})
