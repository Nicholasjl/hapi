import { describe, expect, it } from 'vitest'
import { HubOutbox } from './hubOutbox'

type Emitted = { event: string; payload: any; acknowledge?: () => void }

function harness() {
    const emitted: Emitted[] = []
    const socket = {
        connected: true,
        emit: (event: string, payload: unknown, acknowledge?: () => void) => {
            emitted.push({ event, payload, acknowledge })
        }
    }
    const outbox = new HubOutbox(socket as unknown as ConstructorParameters<typeof HubOutbox>[0])
    const send = (text: string) => outbox.sendMessage({ sid: 's', message: text })
    return { emitted, socket, outbox, send }
}

describe('HubOutbox', () => {
    it('sends plain events to a hub outside a cluster', () => {
        const { emitted, outbox, send, socket } = harness()
        send('one')
        socket.connected = false
        outbox.sendMessagesConsumed({ sid: 's', localIds: ['l'] })
        expect(emitted).toEqual([
            { event: 'message', payload: { sid: 's', message: 'one' }, acknowledge: undefined },
            { event: 'messages-consumed', payload: { sid: 's', localIds: ['l'] }, acknowledge: undefined }
        ])
        expect(outbox.size).toBe(0)
    })

    it('repeats unacknowledged events in order with their original positions', () => {
        const { emitted, outbox, send } = harness()
        outbox.enable()
        send('one')
        send('two')
        outbox.sendMessagesConsumed({ sid: 's', localIds: ['l'] })
        emitted[0]!.acknowledge!()
        expect(outbox.size).toBe(2)

        const original = emitted.splice(0).slice(1).map(({ event, payload }) => ({ event, payload }))
        outbox.resend()
        expect(emitted.map(({ event, payload }) => ({ event, payload }))).toEqual(original)
        expect(original[0]!.payload.outbox.n).toBe(2)
    })

    it('takes a later acknowledgement as covering earlier events', () => {
        const { emitted, outbox, send } = harness()
        outbox.enable()
        send('one')
        send('two')
        send('three')
        emitted[1]!.acknowledge!()
        expect(outbox.size).toBe(1)
        emitted[0]!.acknowledge!()
        expect(outbox.size).toBe(1)
    })

    it('holds events while disconnected and sends each once on reconnect', () => {
        const { emitted, outbox, send, socket } = harness()
        outbox.enable()
        socket.connected = false
        send('offline')
        expect(emitted).toEqual([])
        socket.connected = true
        outbox.resend()
        expect(emitted.map(({ payload }) => payload.message)).toEqual(['offline'])
    })
})
