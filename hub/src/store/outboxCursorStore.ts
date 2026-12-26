import type { Database } from 'bun:sqlite'
import type { OutboxPosition } from '@hapi/protocol'
import { prepareCached } from './statementCache'

export function createOutboxCursorTable(db: Database): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS outbox_cursors (
            session_id TEXT NOT NULL,
            outbox_id TEXT NOT NULL,
            last_n INTEGER NOT NULL,
            PRIMARY KEY (session_id, outbox_id),
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        )
    `)
}

/**
 * How far the hub got in each CLI process's outgoing messages. A CLI repeats
 * unacknowledged messages in order after a failover, so one number per CLI is
 * enough to tell a repeat from a new message.
 */
export class OutboxCursorStore {
    constructor(private readonly db: Database) {
    }

    hasReceived(sessionId: string, position: OutboxPosition): boolean {
        const row = prepareCached(this.db, 'SELECT last_n FROM outbox_cursors WHERE session_id = ? AND outbox_id = ?')
            .get(sessionId, position.id) as { last_n: number } | null
        return row !== null && position.n <= row.last_n
    }

    /** Call in the transaction that stores the message. */
    advance(sessionId: string, position: OutboxPosition): void {
        prepareCached(this.db, `
            INSERT INTO outbox_cursors (session_id, outbox_id, last_n) VALUES (?, ?, ?)
            ON CONFLICT(session_id, outbox_id) DO UPDATE SET last_n = excluded.last_n
        `).run(sessionId, position.id, position.n)
    }
}
