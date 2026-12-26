import type { ClientToServerEvents, ServerToClientEvents } from '@hapi/protocol'
import { randomUUID } from 'node:crypto'
import type { Socket } from 'socket.io-client'

type MessagePayload = Parameters<ClientToServerEvents['message']>[0]
type ConsumedPayload = Parameters<ClientToServerEvents['messages-consumed']>[0]

type PendingEvent = { n: number; transmit: (acknowledged: () => void) => void }

/**
 * Outgoing chat events, kept until the hub cluster has them on two nodes and
 * repeated in order after a reconnect.
 *
 * A hub outside a cluster never acknowledges, so until one announces itself
 * events are sent once, as plain socket.io emits.
 */
export class HubOutbox {
    private readonly id = randomUUID()
    private readonly pending: PendingEvent[] = []
    private lastNumber = 0
    private acknowledges = false

    constructor(private readonly socket: Socket<ServerToClientEvents, ClientToServerEvents>) {
    }

    get size(): number {
        return this.pending.length
    }

    /** Call when the connected hub says it belongs to a cluster. */
    enable(): void {
        this.acknowledges = true
    }

    /** Call on every connect. */
    resend(): void {
        for (const event of this.pending) this.transmit(event)
    }

    sendMessage(payload: MessagePayload): void {
        if (!this.acknowledges) {
            this.socket.emit('message', payload)
            return
        }
        const n = this.lastNumber + 1
        this.enqueue(n, (acknowledged) => {
            this.socket.emit('message', { ...payload, outbox: { id: this.id, n } }, acknowledged)
        })
    }

    /** Repeating this event has no effect on the hub, so it needs no position. */
    sendMessagesConsumed(payload: ConsumedPayload): void {
        if (!this.acknowledges) {
            this.socket.emit('messages-consumed', payload)
            return
        }
        this.enqueue(this.lastNumber + 1, (acknowledged) => {
            this.socket.emit('messages-consumed', payload, acknowledged)
        })
    }

    private enqueue(n: number, transmit: PendingEvent['transmit']): void {
        this.lastNumber = n
        const event = { n, transmit }
        this.pending.push(event)
        this.transmit(event)
    }

    private transmit(event: PendingEvent): void {
        // While disconnected the event waits here: socket.io's own buffer would send it twice.
        if (!this.socket.connected) return
        event.transmit(() => {
            // The hub handles events in order, so this also covers earlier ones.
            while (this.pending.length > 0 && this.pending[0]!.n <= event.n) this.pending.shift()
        })
    }
}
