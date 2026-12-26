import { useQuery } from '@tanstack/react-query'
import type { HubClusterNode } from '@hapi/protocol/apiTypes'
import { getNamespaceFromToken } from '@/components/settings/SettingsNav'
import { SettingsRow, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { Badge } from '@/components/ui/badge'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'

const REFRESH_INTERVAL_MS = 5_000

function HubRow(props: { node: HubClusterNode }) {
    const { t } = useTranslation()
    const { node } = props

    if (node.role === 'primary') {
        return (
            <SettingsRow
                label={node.name}
                description={t('settings.cluster.primary.description')}
                trailing={<Badge variant="success">{t('settings.cluster.primary')}</Badge>}
            />
        )
    }
    if (node.role === 'arbiter') {
        return (
            <SettingsRow
                label={node.name}
                description={t('settings.cluster.arbiter')}
                trailing={(
                    <Badge variant={node.online ? 'default' : 'warning'}>
                        {t(node.online ? 'settings.cluster.arbiter.online' : 'settings.cluster.state.offline')}
                    </Badge>
                )}
            />
        )
    }
    const lastSeen = node.state === 'offline' && node.lastSeenAt !== null
        ? t('settings.cluster.lastSeen', { time: formatRelativeTime(node.lastSeenAt, t) ?? '' })
        : null
    return (
        <SettingsRow
            label={node.name}
            description={[t('settings.cluster.standby'), lastSeen].filter(Boolean).join(' · ')}
            trailing={(
                <Badge variant={node.state === 'synced' ? 'default' : 'warning'}>
                    {t(`settings.cluster.state.${node.state}`)}
                </Badge>
            )}
        />
    )
}

/** Which hub serves requests and how far each standby is. Shown to the hub owner only. */
export function HubClusterSection() {
    const { t } = useTranslation()
    const { api, token } = useAppContext()
    const isOwner = getNamespaceFromToken(token) === 'default'
    const query = useQuery({
        queryKey: queryKeys.hubCluster,
        queryFn: () => api.getHubCluster(),
        enabled: isOwner,
        refetchInterval: REFRESH_INTERVAL_MS,
    })
    if (!isOwner) return null

    if (query.isError) {
        // Earlier results may name a primary that has failed since.
        return (
            <SettingsSection title={t('settings.cluster.section')}>
                <div role="alert" className="px-3 py-3 text-sm text-red-600 dark:text-red-400">{t('settings.cluster.error')}</div>
            </SettingsSection>
        )
    }
    if (!query.data) return null

    const { cluster } = query.data
    if (!cluster) {
        return (
            <SettingsSection title={t('settings.cluster.section')}>
                <div className="px-3 py-3 text-sm text-[var(--app-hint)]">{t('settings.cluster.single')}</div>
            </SettingsSection>
        )
    }
    return (
        <SettingsSection
            title={t('settings.cluster.section')}
            description={[
                t(cluster.autoFailover ? 'settings.cluster.autoFailover.on' : 'settings.cluster.autoFailover.off'),
                cluster.votes && t('settings.cluster.votes', cluster.votes),
            ].filter(Boolean).join(' ')}
        >
            {cluster.nodes.map((node) => <HubRow key={node.id} node={node} />)}
        </SettingsSection>
    )
}
