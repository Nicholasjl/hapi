import type { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { decodeMessageContent } from '../store/contentCodec'
import {
    indexMessageContent,
    invalidateMessageContentSearchInjectedTurnCache,
    removeMessageContentSearchIndex
} from '../store/messageContentSearch'
import { prepareCached } from '../store/statementCache'
import { DatabaseSnapshotSource } from './databaseSnapshot'

/**
 * Ordered, row-level replication log for the hub database.
 *
 * TEMP triggers record every business-table change in the same transaction
 * that makes it, so a change and its log entry commit or roll back together.
 * The triggers belong to this connection only: a hub that never enables
 * replication keeps its schema and write path unchanged.
 *
 * The same triggers are the write fence. A connection in `fenced` mode cannot
 * change a business table at all, whatever code path attempts it.
 */

/** Row operations, plus `N` (marks the start of a term), `C` (checksum) and `F` (file change). */
export type ReplicationOp = 'I' | 'U' | 'D' | 'N' | 'C' | 'F'

export type ReplicationEntry = {
    index: number
    term: number
    table: string
    op: ReplicationOp
    /** JSON array of primary-key values before the change (`U` and `D`). */
    key: string | null
    /** JSON array of column values after the change (`I` and `U`), or the payload of `C` and `F`. */
    row: string | null
}

/** A file outside the database. `data` is base64, or null when the path was removed. */
export type ReplicatedFile = {
    path: string
    data: string | null
}

export type ReplicationPosition = {
    index: number
    term: number
}

export type ReplicationMode = 'capture' | 'apply' | 'fenced'

type ReplicatedTable = {
    name: string
    /** Sorted by name: physical order differs between new and migrated databases. */
    columns: string[]
    keyColumns: string[]
}

type ChecksumPayload = {
    afterKey: string | null
    throughKey: string | null
    rows: number
    hash: string
}

type LogRow = {
    idx: number
    term: number
    tbl: string
    op: ReplicationOp
    key_json: string | null
    row_json: string | null
}

/** The replica no longer matches the primary and must be rebuilt from a snapshot. */
export class ReplicationDivergedError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'ReplicationDivergedError'
    }
}

export const HUB_FENCED_MESSAGE = 'hub is not the primary: write rejected'

// Full-text search tables are derived from `messages`. Their row ids are local
// to each database, so a replica maintains its own copy.
const DERIVED_TABLE_PREFIX = 'message_content_search'
const LOG_TABLE_PREFIX = 'repl_'

function quoteIdentifier(name: string): string {
    return `"${name.replaceAll('"', '""')}"`
}

function quoteText(value: string): string {
    return `'${value.replaceAll("'", "''")}'`
}

/** SQL expression for a JSON array of column values. BLOBs become `{"b":"<hex>"}`. */
function encodeColumnsSql(columns: string[], source: string): string {
    const values = columns.map((column) => {
        const value = `${source}${quoteIdentifier(column)}`
        return `CASE typeof(${value}) WHEN 'blob' THEN '{"b":"' || hex(${value}) || '"}' ELSE json_quote(${value}) END`
    })
    return `'[' || ${values.join(` || ',' || `)} || ']'`
}

/** Inverse of {@link encodeColumnsSql} for one array position. */
function decodeValueSql(parameter: string, position: number): string {
    const path = `'$[${position}]'`
    return `CASE json_type(${parameter}, ${path})
        WHEN 'object' THEN unhex(json_extract(${parameter}, '$[${position}].b'))
        ELSE json_extract(${parameter}, ${path}) END`
}

export class ReplicationLog {
    private readonly tables = new Map<string, ReplicatedTable>()
    private checksumCursor: { tableIndex: number; afterKey: string | null } = { tableIndex: 0, afterKey: null }

    /** Writes a replicated file on this node. Must be durable when it returns. */
    fileSink: ((file: ReplicatedFile) => void) | null = null

    private constructor(private readonly db: Database) {
    }

    /**
     * Attach to an open database whose schema is current. The connection
     * starts fenced: nothing can write until {@link promote} or an apply.
     */
    static attach(db: Database): ReplicationLog {
        const log = new ReplicationLog(db)
        // Both copies must survive a power loss before a write is confirmed.
        db.exec('PRAGMA synchronous = FULL')
        // Makes REPLACE conflict resolution fire the delete triggers.
        db.exec('PRAGMA recursive_triggers = ON')
        db.exec(`
            CREATE TABLE IF NOT EXISTS repl_log (
                idx INTEGER PRIMARY KEY,
                term INTEGER NOT NULL,
                tbl TEXT NOT NULL,
                op TEXT NOT NULL,
                key_json TEXT,
                row_json TEXT
            );
            CREATE TABLE IF NOT EXISTS repl_meta (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                log_id TEXT NOT NULL,
                term INTEGER NOT NULL,
                -- NULL while this database is the writer: everything in the log is applied.
                applied_index INTEGER
            );
            CREATE TEMP TABLE repl_mode (mode TEXT NOT NULL);
            INSERT INTO repl_mode (mode) VALUES ('fenced');
        `)
        log.discoverTables()
        log.createTriggers()
        return log
    }

    /**
     * Forget the log of a database that is about to be written without
     * capture. A replica would silently miss those writes, so the next
     * attach starts a new log and replicas rebuild from a snapshot.
     */
    static invalidate(db: Database): void {
        const present = db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'repl_meta'`).get()
        if (!present) return
        db.exec('DROP TABLE repl_meta; DROP TABLE repl_log;')
    }

    get mode(): ReplicationMode {
        const row = prepareCached(this.db, 'SELECT mode FROM temp.repl_mode').get() as { mode: ReplicationMode }
        return row.mode
    }

    /** Null until this database has been promoted once or restored from a snapshot. */
    get logId(): string | null {
        return this.meta()?.log_id ?? null
    }

    get term(): number {
        return this.meta()?.term ?? 0
    }

    /** Last committed entry. Call outside a transaction. */
    head(): ReplicationPosition {
        const row = prepareCached(this.db, 'SELECT idx, term FROM repl_log ORDER BY idx DESC LIMIT 1')
            .get() as { idx: number; term: number } | null
        return row ? { index: row.idx, term: row.term } : { index: 0, term: 0 }
    }

    /** Last entry whose effect is visible in the business tables. */
    applied(): ReplicationPosition {
        const index = this.meta()?.applied_index ?? this.head().index
        const row = prepareCached(this.db, 'SELECT term FROM repl_log WHERE idx = ?').get(index) as { term: number } | null
        return { index, term: row?.term ?? 0 }
    }

    /** Identifies table layout. Rows are positional, so both ends must agree. */
    schemaFingerprint(): string {
        const layout = [...this.tables.values()].map((table) => [table.name, table.columns, table.keyColumns])
        return createHash('sha256').update(JSON.stringify(layout)).digest('hex')
    }

    /**
     * Become the writer for `term`. Entries received past the last commit
     * boundary were never acknowledged and are dropped.
     */
    promote(term: number): void {
        if (!Number.isSafeInteger(term) || term <= this.term) {
            throw new Error(`Cannot promote to term ${term}: current term is ${this.term}`)
        }
        this.db.transaction(() => {
            const meta = this.meta()
            if (meta) {
                this.db.prepare('DELETE FROM repl_log WHERE idx > ?').run(this.applied().index)
                this.db.prepare('UPDATE repl_meta SET term = ?, applied_index = NULL').run(term)
            } else {
                this.db.prepare(
                    'INSERT INTO repl_meta (singleton, log_id, term, applied_index) VALUES (1, ?, ?, NULL)'
                ).run(randomUUID(), term)
            }
            this.append('', 'N', null)
            this.setMode('capture')
        })()
        this.checksumCursor = { tableIndex: 0, afterKey: null }
    }

    /** Reject every later business write on this connection. */
    fence(): void {
        this.setMode('fenced')
    }

    /** Throws when the disk cannot take a write. */
    assertWritable(): void {
        this.db.exec('UPDATE repl_meta SET term = term')
    }

    createSnapshotSource(dbPath: string): DatabaseSnapshotSource {
        return new DatabaseSnapshotSource(this.db, dbPath)
    }

    /** Whether `position` is part of this log, so entries after it can follow. */
    contains(position: ReplicationPosition): boolean {
        const row = prepareCached(this.db, 'SELECT term FROM repl_log WHERE idx = ?')
            .get(position.index) as { term: number } | null
        return row?.term === position.term
    }

    /** Entries after `index` in order, limited by count and by payload size. */
    read(index: number, limits: { entries: number; bytes: number }): ReplicationEntry[] {
        const statement = this.db.prepare(
            'SELECT idx, term, tbl, op, key_json, row_json FROM repl_log WHERE idx > ? ORDER BY idx LIMIT ?'
        )
        const entries: ReplicationEntry[] = []
        let bytes = 0
        try {
            for (const row of statement.iterate(index, limits.entries) as IterableIterator<LogRow>) {
                bytes += (row.key_json?.length ?? 0) + (row.row_json?.length ?? 0)
                if (entries.length > 0 && bytes > limits.bytes) break
                entries.push({
                    index: row.idx,
                    term: row.term,
                    table: row.tbl,
                    op: row.op,
                    key: row.key_json,
                    row: row.row_json
                })
            }
        } finally {
            statement.finalize()
        }
        return entries
    }

    /**
     * Persist entries from the primary. `boundary` is an index at which the
     * primary had no transaction open. Business tables only advance once every
     * entry up to it is present, so readers never see part of a transaction.
     */
    receive(entries: ReplicationEntry[], boundary: number): void {
        const meta = this.meta()
        if (!meta) throw new ReplicationDivergedError('Replica has no log: restore a snapshot first')
        if (this.mode === 'capture') throw new Error('A primary cannot receive replicated entries')
        if (entries.length === 0) return
        const applied = this.applied().index

        // Every cascaded delete is in the log as its own entry.
        this.db.exec('PRAGMA foreign_keys = OFF')
        try {
            this.db.transaction(() => {
                let previous = this.head()
                const insert = prepareCached(this.db,
                    'INSERT INTO repl_log (idx, term, tbl, op, key_json, row_json) VALUES (?, ?, ?, ?, ?, ?)'
                )
                for (const entry of entries) {
                    if (entry.index !== previous.index + 1 || entry.term < previous.term) {
                        throw new ReplicationDivergedError(
                            `Entry ${entry.index}@${entry.term} does not follow ${previous.index}@${previous.term}`
                        )
                    }
                    insert.run(entry.index, entry.term, entry.table, entry.op, entry.key, entry.row)
                    previous = entry
                }
                this.db.prepare('UPDATE repl_meta SET term = ?, applied_index = ?').run(previous.term, applied)
                if (previous.index !== boundary) return

                this.setMode('apply')
                this.applyThrough(applied, boundary)
                this.setMode('fenced')
                this.db.prepare('UPDATE repl_meta SET applied_index = ?').run(boundary)
            })()
        } finally {
            this.db.exec('PRAGMA foreign_keys = ON')
        }
    }

    /**
     * Append a checksum of the next slice of rows. A replica verifies it while
     * replaying this entry, when both databases are at the same position.
     */
    appendChecksum(rowLimit: number): void {
        if (this.mode !== 'capture') return
        const tables = [...this.tables.values()]
        const table = tables[this.checksumCursor.tableIndex % tables.length]!
        const payload = this.checksum(table, this.checksumCursor.afterKey, null, rowLimit)
        this.db.transaction(() => this.append(table.name, 'C', JSON.stringify(payload)))()
        this.checksumCursor = payload.throughKey === null
            ? { tableIndex: (this.checksumCursor.tableIndex + 1) % tables.length, afterKey: null }
            : { tableIndex: this.checksumCursor.tableIndex, afterKey: payload.throughKey }
    }

    /** Record a file change, in order with the database changes around it. */
    appendFile(file: ReplicatedFile): void {
        if (this.mode === 'fenced') throw new Error(HUB_FENCED_MESSAGE)
        this.append('', 'F', JSON.stringify(file))
    }

    /** Drop entries before `index`. The last applied entry always stays, for position matching. */
    trimBefore(index: number): number {
        const limit = Math.min(index, this.applied().index)
        return this.db.prepare('DELETE FROM repl_log WHERE idx < ?').run(limit).changes
    }

    private meta(): { log_id: string; term: number; applied_index: number | null } | null {
        return prepareCached(this.db, 'SELECT log_id, term, applied_index FROM repl_meta')
            .get() as { log_id: string; term: number; applied_index: number | null } | null
    }

    private setMode(mode: ReplicationMode): void {
        this.db.prepare('UPDATE temp.repl_mode SET mode = ?').run(mode)
    }

    private append(table: string, op: ReplicationOp, row: string | null): void {
        this.db.prepare(
            'INSERT INTO repl_log (term, tbl, op, row_json) SELECT term, ?, ?, ? FROM repl_meta'
        ).run(table, op, row)
    }

    private discoverTables(): void {
        const names = this.db.prepare(`
            SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name
        `).all() as Array<{ name: string }>
        for (const { name } of names) {
            if (name.startsWith('sqlite_') || name.startsWith(LOG_TABLE_PREFIX) || name.startsWith(DERIVED_TABLE_PREFIX)) {
                continue
            }
            const columns = this.db.prepare(`PRAGMA table_info(${quoteIdentifier(name)})`)
                .all() as Array<{ name: string; pk: number }>
            const keyColumns = columns
                .filter((column) => column.pk > 0)
                .sort((left, right) => left.pk - right.pk)
                .map((column) => column.name)
            if (keyColumns.length === 0) throw new Error(`Cannot replicate table without a primary key: ${name}`)
            this.tables.set(name, { name, columns: columns.map((column) => column.name).sort(), keyColumns })
        }
    }

    private createTriggers(): void {
        for (const table of this.tables.values()) {
            const events: Array<{ op: 'I' | 'U' | 'D'; event: string; key: string; row: string }> = [
                { op: 'I', event: 'INSERT', key: 'NULL', row: encodeColumnsSql(table.columns, 'NEW.') },
                {
                    op: 'U',
                    event: 'UPDATE',
                    key: encodeColumnsSql(table.keyColumns, 'OLD.'),
                    row: encodeColumnsSql(table.columns, 'NEW.')
                },
                { op: 'D', event: 'DELETE', key: encodeColumnsSql(table.keyColumns, 'OLD.'), row: 'NULL' }
            ]
            for (const { op, event, key, row } of events) {
                this.db.exec(`
                    CREATE TEMP TRIGGER ${quoteIdentifier(`repl_${event.toLowerCase()}_${table.name}`)}
                    AFTER ${event} ON main.${quoteIdentifier(table.name)}
                    BEGIN
                        SELECT RAISE(ABORT, ${quoteText(HUB_FENCED_MESSAGE)})
                            WHERE (SELECT mode FROM temp.repl_mode) = 'fenced';
                        INSERT INTO repl_log (term, tbl, op, key_json, row_json)
                            SELECT term, ${quoteText(table.name)}, '${op}', ${key}, ${row} FROM repl_meta
                            WHERE (SELECT mode FROM temp.repl_mode) = 'capture';
                    END
                `)
            }
        }
    }

    private applyThrough(after: number, through: number): void {
        const statement = this.db.prepare(
            'SELECT idx, term, tbl, op, key_json, row_json FROM repl_log WHERE idx > ? AND idx <= ? ORDER BY idx LIMIT 500'
        )
        let position = after
        while (position < through) {
            const rows = statement.all(position, through) as LogRow[]
            for (const row of rows) this.applyEntry(row)
            position = rows[rows.length - 1]!.idx
        }
    }

    private applyEntry(entry: LogRow): void {
        if (entry.op === 'N') return
        if (entry.op === 'F') {
            if (!this.fileSink) throw new Error('No file sink configured for replicated files')
            this.fileSink(JSON.parse(entry.row_json!) as ReplicatedFile)
            return
        }
        const table = this.tables.get(entry.tbl)
        if (!table) throw new ReplicationDivergedError(`Unknown replicated table: ${entry.tbl}`)
        if (entry.op === 'C') {
            this.verifyChecksum(table, JSON.parse(entry.row_json!) as ChecksumPayload, entry.idx)
            return
        }

        const name = quoteIdentifier(table.name)
        const previousSessionId = table.name === 'messages' && entry.op !== 'I'
            ? this.messageSessionId(entry)
            : null
        const keyFilter = (parameter: string) => table.keyColumns
            .map((column, position) => `${quoteIdentifier(column)} = ${decodeValueSql(parameter, position)}`)
            .join(' AND ')
        let changes: number
        try {
            if (entry.op === 'I') {
                changes = prepareCached(this.db, `
                    INSERT INTO ${name} (${table.columns.map(quoteIdentifier).join(', ')})
                    SELECT ${table.columns.map((_, position) => decodeValueSql('?1', position)).join(', ')}
                `).run(entry.row_json).changes
            } else if (entry.op === 'U') {
                const assignments = table.columns
                    .map((column, position) => `${quoteIdentifier(column)} = ${decodeValueSql('?1', position)}`)
                changes = prepareCached(this.db, `UPDATE ${name} SET ${assignments.join(', ')} WHERE ${keyFilter('?2')}`)
                    .run(entry.row_json, entry.key_json).changes
            } else {
                changes = prepareCached(this.db, `DELETE FROM ${name} WHERE ${keyFilter('?1')}`)
                    .run(entry.key_json).changes
            }
        } catch (error) {
            throw new ReplicationDivergedError(
                `Entry ${entry.idx} (${entry.op} ${table.name}) failed: ${error instanceof Error ? error.message : String(error)}`
            )
        }
        // `changes` also counts rows written by triggers, so only zero is conclusive.
        if (changes === 0) {
            throw new ReplicationDivergedError(`Entry ${entry.idx} (${entry.op} ${table.name}) matched no row`)
        }
        if (table.name === 'messages') this.reindexMessage(table, entry, previousSessionId)
    }

    private messageSessionId(entry: LogRow): string | null {
        const row = prepareCached(this.db, `SELECT session_id FROM messages WHERE id = json_extract(?, '$[0]')`)
            .get(entry.key_json) as { session_id: string } | null
        return row?.session_id ?? null
    }

    private reindexMessage(table: ReplicatedTable, entry: LogRow, previousSessionId: string | null): void {
        if (entry.op === 'D') {
            // The deleted row may be the one that marked a turn as injected.
            if (previousSessionId) invalidateMessageContentSearchInjectedTurnCache(this.db, [previousSessionId])
            removeMessageContentSearchIndex(this.db, (JSON.parse(entry.key_json!) as [string])[0])
            return
        }
        const id = (JSON.parse(entry.row_json!) as unknown[])[table.columns.indexOf('id')] as string
        const message = prepareCached(this.db,
            'SELECT session_id, content, created_at, seq, invoked_at FROM messages WHERE id = ?'
        ).get(id) as {
            session_id: string
            content: string | Uint8Array
            created_at: number
            seq: number
            invoked_at: number | null
        }
        if (previousSessionId && previousSessionId !== message.session_id) {
            invalidateMessageContentSearchInjectedTurnCache(this.db, [previousSessionId, message.session_id])
        }
        indexMessageContent(this.db, {
            id,
            sessionId: message.session_id,
            content: decodeMessageContent(message.content),
            createdAt: message.created_at,
            seq: message.seq,
            invokedAt: message.invoked_at
        })
    }

    /** Hash rows after `afterKey`, either up to `throughKey` or up to `rowLimit` rows. */
    private checksum(
        table: ReplicatedTable,
        afterKey: string | null,
        throughKey: string | null,
        rowLimit: number
    ): ChecksumPayload {
        const keyList = `(${table.keyColumns.map(quoteIdentifier).join(', ')})`
        const decodedKey = (parameter: string) =>
            `(${table.keyColumns.map((_, position) => decodeValueSql(parameter, position)).join(', ')})`
        const filters = ['1']
        const parameters: Array<string | number> = [rowLimit]
        if (afterKey !== null) {
            parameters.push(afterKey)
            filters.push(`${keyList} > ${decodedKey(`?${parameters.length}`)}`)
        }
        if (throughKey !== null) {
            parameters.push(throughKey)
            filters.push(`${keyList} <= ${decodedKey(`?${parameters.length}`)}`)
        }
        const rows = this.db.prepare(`
            SELECT ${encodeColumnsSql(table.keyColumns, '')} AS key_json,
                   ${encodeColumnsSql(table.columns, '')} AS row_json
            FROM ${quoteIdentifier(table.name)}
            WHERE ${filters.join(' AND ')}
            ORDER BY ${table.keyColumns.map(quoteIdentifier).join(', ')}
            LIMIT ?1
        `).all(...parameters) as Array<{ key_json: string; row_json: string }>
        const hash = createHash('sha256')
        for (const row of rows) hash.update(row.row_json).update('\n')
        return {
            afterKey,
            // A short slice reached the end of the table.
            throughKey: rows.length < rowLimit ? null : rows[rows.length - 1]!.key_json,
            rows: rows.length,
            hash: hash.digest('hex')
        }
    }

    private verifyChecksum(table: ReplicatedTable, expected: ChecksumPayload, index: number): void {
        // One extra row detects rows that only the replica has.
        const actual = this.checksum(table, expected.afterKey, expected.throughKey, expected.rows + 1)
        if (actual.rows !== expected.rows || actual.hash !== expected.hash) {
            throw new ReplicationDivergedError(`Checksum mismatch in ${table.name} at entry ${index}`)
        }
    }
}
