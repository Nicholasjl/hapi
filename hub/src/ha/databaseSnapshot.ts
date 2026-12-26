import { Database } from 'bun:sqlite'
import { openSync, read } from 'node:fs'
import { promisify } from 'node:util'

const readAt = promisify(read)

const CHUNK_BYTES = 4 * 1024 * 1024

/**
 * Streams a consistent copy of a WAL database without blocking writers.
 *
 * After a truncating checkpoint the main file holds everything. A reader that
 * starts at that point stops later checkpoints from changing the file, so its
 * bytes can be sent while new writes go to the WAL.
 */
export class DatabaseSnapshotSource {
    /**
     * Never closed. Closing any descriptor of a file drops all POSIX locks the
     * process holds on it, including the ones SQLite relies on.
     */
    private descriptor: number | null = null

    constructor(private readonly db: Database, private readonly path: string) {
    }

    stream(onChunk: () => void): { size: number; body: ReadableStream<Uint8Array> } {
        const descriptor = this.descriptor ??= openSync(this.path, 'r')

        // Nothing may write between the checkpoint and the reader's first query.
        const checkpoint = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number }
        if (checkpoint.busy !== 0) throw new Error('Database is busy, retry the snapshot later')
        const reader = new Database(this.path, { readonly: true })
        reader.exec('BEGIN')
        reader.prepare('SELECT COUNT(*) FROM sqlite_schema').get()
        const { page_count: pages } = reader.prepare('PRAGMA page_count').get() as { page_count: number }
        const { page_size: pageSize } = reader.prepare('PRAGMA page_size').get() as { page_size: number }
        const size = pages * pageSize

        let offset = 0
        const release = () => {
            reader.exec('ROLLBACK')
            reader.close()
        }
        const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    const buffer = new Uint8Array(Math.min(CHUNK_BYTES, size - offset))
                    const { bytesRead } = await readAt(descriptor, buffer, 0, buffer.length, offset)
                    if (bytesRead === 0) throw new Error('Database file ended early')
                    offset += bytesRead
                    onChunk()
                    controller.enqueue(buffer.subarray(0, bytesRead))
                    if (offset < size) return
                    release()
                    controller.close()
                } catch (error) {
                    release()
                    controller.error(error)
                }
            },
            cancel: release
        })
        return { size, body }
    }
}
