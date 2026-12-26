import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { HUB_FENCED_MESSAGE, ReplicationDivergedError, type ReplicationLog } from './replicationLog'

const NO_LIMIT = { entries: 100_000, bytes: Number.MAX_SAFE_INTEGER }

let directory: string
let primary: Store
let replica: Store
let openStores: Store[]

function open(name: string): Store {
    const store = new Store(join(directory, name), { replication: true })
    openStores.push(store)
    return store
}

function log(store: Store): ReplicationLog {
    return store.replication!
}

function rawDb(store: Store): Database {
    return (store as unknown as { db: Database }).db
}

function snapshot(source: Store, name: string): void {
    rawDb(source).prepare('VACUUM INTO ?').run(join(directory, name))
}

function catchUp(from: Store, to: Store): void {
    log(to).receive(log(from).read(log(to).head().index, NO_LIMIT), log(from).head().index)
}

function businessRows(store: Store): Record<string, unknown[]> {
    const db = rawDb(store)
    const tables = db.prepare(`
        SELECT name FROM sqlite_schema WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'repl_%' AND name NOT LIKE 'message_content_search%'
        ORDER BY name
    `).all() as Array<{ name: string }>
    return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT rowid, * FROM ${name} ORDER BY rowid`).all()]))
}

function createSession(store: Store, tag: string): string {
    return store.sessions.getOrCreateSession(tag, { path: '/work', host: 'test' }, null, 'default').id
}

function userMessage(text: string): unknown {
    return { role: 'user', content: { type: 'text', text } }
}

beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'hapi-repl-'))
    openStores = []
    primary = open('primary.db')
    log(primary).promote(1)
    snapshot(primary, 'replica.db')
    replica = open('replica.db')
})

afterEach(() => {
    for (const store of openStores) store.close()
    rmSync(directory, { recursive: true, force: true })
})

describe('ReplicationLog', () => {
    it('replays inserts, updates, compressed content and cascaded deletes exactly', () => {
        const kept = createSession(primary, 'kept')
        const removed = createSession(primary, 'removed')
        primary.messages.addMessage(kept, userMessage('short 中文 "quoted" \u0000 text'), 'local-1')
        primary.messages.addMessage(kept, userMessage('compressed '.repeat(200)), 'local-2')
        primary.messages.addMessage(removed, userMessage('gone'), 'local-3')
        primary.recordMessagesConsumed(kept, ['local-1'], Date.now(), 'default')
        rawDb(primary).prepare('UPDATE sessions SET active_at = 1.5 WHERE id = ?').run(kept)
        rawDb(primary).prepare('DELETE FROM sessions WHERE id = ?').run(removed)

        catchUp(primary, replica)

        expect(businessRows(replica)).toEqual(businessRows(primary))
        const stored = rawDb(replica).prepare('SELECT typeof(content) AS type FROM messages ORDER BY seq').all()
        expect(stored).toEqual([{ type: 'text' }, { type: 'blob' }])
    })

    it('keeps full-text search in step on the replica', () => {
        const session = createSession(primary, 'search')
        primary.messages.addMessage(session, userMessage('needle in a haystack'), 'local-1')
        primary.recordMessagesConsumed(session, ['local-1'], Date.now(), 'default')
        const removed = createSession(primary, 'search-removed')
        primary.messages.addMessage(removed, userMessage('needle to remove'))
        catchUp(primary, replica)
        const indexed = (store: Store) => rawDb(store)
            .prepare('SELECT searchable_text, message_id, session_id, seq, role FROM message_content_search ORDER BY message_id')
            .all()
        expect(indexed(replica)).toHaveLength(2)
        expect(indexed(replica)).toEqual(indexed(primary))
    })

    it('leaves no log entry when the transaction rolls back', () => {
        const before = log(primary).head()
        expect(() => primary.runInTransaction(() => {
            createSession(primary, 'rolled-back')
            throw new Error('abort')
        })).toThrow('abort')
        expect(log(primary).head()).toEqual(before)
    })

    it('does not expose part of a transaction', () => {
        primary.runInTransaction(() => {
            createSession(primary, 'one')
            createSession(primary, 'two')
        })
        const boundary = log(primary).head().index
        const entries = log(primary).read(log(replica).head().index, NO_LIMIT)
        log(replica).receive(entries.slice(0, 1), boundary)
        expect(businessRows(replica).sessions).toEqual([])
        expect(log(replica).applied().index).toBeLessThan(log(replica).head().index)

        log(replica).receive(entries.slice(1), boundary)
        expect(businessRows(replica).sessions).toHaveLength(2)
    })

    it('rejects every business write unless promoted', () => {
        expect(() => createSession(replica, 'nope')).toThrow(HUB_FENCED_MESSAGE)
        createSession(primary, 'before')
        log(primary).fence()
        expect(() => createSession(primary, 'after')).toThrow(HUB_FENCED_MESSAGE)
        expect(businessRows(primary).sessions).toHaveLength(1)
    })

    it('continues the log under a higher term after promotion', () => {
        createSession(primary, 'from-first')
        catchUp(primary, replica)
        log(primary).fence()
        log(replica).promote(2)
        createSession(replica, 'from-second')

        // The old primary has no extra entries, so it can simply follow.
        expect(log(replica).contains(log(primary).head())).toBe(true)
        catchUp(replica, primary)
        expect(businessRows(primary)).toEqual(businessRows(replica))
        expect(log(primary).term).toBe(2)
        expect(() => log(replica).promote(2)).toThrow('Cannot promote')
    })

    it('detects an old primary holding entries the new primary never had', () => {
        catchUp(primary, replica)
        createSession(primary, 'never-replicated')
        log(primary).fence()
        log(replica).promote(2)
        createSession(replica, 'new-history')
        expect(log(replica).contains(log(primary).head())).toBe(false)
    })

    it('drops a partly received transaction when promoted', () => {
        primary.runInTransaction(() => {
            createSession(primary, 'one')
            createSession(primary, 'two')
        })
        const entries = log(primary).read(log(replica).head().index, NO_LIMIT)
        log(replica).receive(entries.slice(0, 1), log(primary).head().index)
        log(replica).promote(2)
        expect(businessRows(replica).sessions).toEqual([])
        expect(log(replica).head().term).toBe(2)
    })

    it('stops on a gap and on a row the replica does not have', () => {
        const session = createSession(primary, 'session')
        createSession(primary, 'another')
        const entries = log(primary).read(log(replica).head().index, NO_LIMIT)
        const boundary = log(primary).head().index
        expect(() => log(replica).receive(entries.slice(1), boundary)).toThrow(ReplicationDivergedError)
        log(replica).receive(entries, boundary)

        const intruder = new Database(join(directory, 'replica.db'))
        intruder.exec('DELETE FROM sessions')
        intruder.close()
        rawDb(primary).prepare('UPDATE sessions SET pinned = 1 WHERE id = ?').run(session)
        expect(() => catchUp(primary, replica)).toThrow(ReplicationDivergedError)
    })

    it('finds silent corruption through checksum entries', () => {
        for (let index = 0; index < 7; index += 1) createSession(primary, `session-${index}`)
        const tableCount = Object.keys(businessRows(primary)).length
        const fullPass = () => {
            for (let step = 0; step < tableCount + 4; step += 1) log(primary).appendChecksum(3)
        }
        fullPass()
        catchUp(primary, replica)

        const intruder = new Database(join(directory, 'replica.db'))
        intruder.exec(`UPDATE sessions SET model = 'tampered' WHERE tag = 'session-5'`)
        intruder.close()
        fullPass()
        expect(() => catchUp(primary, replica)).toThrow('Checksum mismatch in sessions')
    })

    it('keeps the last entry when trimming so replicas can still match', () => {
        createSession(primary, 'session')
        const head = log(primary).head()
        log(primary).trimBefore(Number.MAX_SAFE_INTEGER)
        expect(log(primary).head()).toEqual(head)
        createSession(primary, 'next')
        expect(log(primary).head().index).toBeGreaterThan(head.index)
    })

    it('starts a new log after the database was written without capture', () => {
        const logId = log(primary).logId
        primary.close()
        const reopened = open('primary.db')
        expect(log(reopened).logId).toBe(logId)
        reopened.close()

        const plain = new Store(join(directory, 'primary.db'))
        openStores.push(plain)
        createSession(plain, 'uncaptured')
        plain.close()
        expect(log(open('primary.db')).logId).toBeNull()
    })
})
