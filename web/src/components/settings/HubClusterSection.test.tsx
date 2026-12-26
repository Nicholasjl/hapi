import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HubClusterSection } from '@/components/settings/HubClusterSection'
import { I18nProvider } from '@/lib/i18n-context'

const getHubCluster = vi.fn()
let namespace = 'default'

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: { getHubCluster }, token: `x.${btoa(JSON.stringify({ ns: namespace }))}.x` }),
}))

function renderSection() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider><HubClusterSection /></I18nProvider>
        </QueryClientProvider>,
    )
}

describe('HubClusterSection', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        namespace = 'default'
    })
    afterEach(cleanup)

    it('marks the primary and the standby state', async () => {
        getHubCluster.mockResolvedValue({
            cluster: {
                autoFailover: false,
                nodes: [
                    { id: 'a', name: 'Deck', role: 'primary' },
                    { id: 'b', name: 'Nick', role: 'standby', state: 'synced', lastSeenAt: Date.now() },
                    { id: 'c', name: 'Spare', role: 'standby', state: 'offline', lastSeenAt: Date.now() - 180_000 },
                    { id: 'd', name: 'Cloud', role: 'arbiter', online: true },
                ],
                votes: { online: 3, total: 4 },
            },
        })
        renderSection()

        expect(await screen.findByText('Deck')).toBeTruthy()
        expect(screen.getByText('Primary')).toBeTruthy()
        expect(screen.getByText('Synced')).toBeTruthy()
        expect(screen.getByText('Offline')).toBeTruthy()
        expect(screen.getByText(/Standby · last seen 3/)).toBeTruthy()
        expect(screen.getByText('Arbiter, votes only and stores no sessions')).toBeTruthy()
        expect(screen.getByText(/Automatic failover is off.*Voting nodes online: 3\/4/)).toBeTruthy()
    })

    it('says when the hub runs alone', async () => {
        getHubCluster.mockResolvedValue({ cluster: null })
        renderSection()
        expect(await screen.findByText('This hub runs alone, without a standby.')).toBeTruthy()
    })

    it('shows a failed read instead of an outdated state', async () => {
        getHubCluster.mockRejectedValue(new Error('HTTP 503'))
        renderSection()
        expect((await screen.findByRole('alert')).textContent).toBe('Could not load the hub status.')
    })

    it('stays hidden from other namespaces', () => {
        namespace = 'guest'
        renderSection()
        expect(screen.queryByText('Hubs')).toBeNull()
        expect(getHubCluster).not.toHaveBeenCalled()
    })
})
