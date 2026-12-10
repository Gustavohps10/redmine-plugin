import { AddonContext, IAddon } from '@rastrokit/sdk'

import { RedmineAnalyticsSource } from './analytics/RedmineAnalyticsSource'
import { RedmineClient } from './client/RedmineClient'
import { RedmineDataSource } from './datasource'
import {
  configurationFieldGroups,
  credentialFieldGroups,
} from './datasource/configFields'
import { getProvidersForVersion } from './datasource/versions/index'
import { readRedmineTimeline } from './observer'
import { REDMINE_CSS } from './theme'

export default class RedmineAddon implements IAddon {
  private activeContext: AddonContext | null = null

  activate(context: AddonContext): void {
    this.activeContext = context

    const profiles = context.contributions.connections.registerProfiles([
      {
        connectionProfileId: 'redmine-instance',
        cardinality: 'multi',
        default: true,
        capabilities: ['dataSource', 'analytics', 'observer'],
        allowedAuthProfileIds: ['redmine-instance'],
        defaultAuthProfileId: 'redmine-instance',
      },
    ])

    if (profiles.isFailure()) {
      void context.host.notifications.error(profiles.failure.messageKey)
      this.activeContext = null
      return
    }

    const schema = context.contributions.connections.registerSchema(
      'redmine-instance',
      [
        { id: 'access', label: 'Credenciais', groups: credentialFieldGroups },
        {
          id: 'server',
          label: 'Configurações',
          groups: configurationFieldGroups,
        },
      ],
    )
    if (schema.isFailure()) {
      context.contributions.connections.unregisterProfiles()
      void context.host.notifications.error(schema.failure.messageKey)
      this.activeContext = null
      return
    }

    const authenticator =
      context.contributions.connections.registerAuthenticator({
        method: 'credentials',
        authProfileId: 'redmine-instance',
        supportsRefresh: false,
        supportsRevocation: false,
        authenticate: async (credentials, configuration) => {
          let apiUrl = ''
          if (typeof configuration.apiUrl === 'string') {
            apiUrl = configuration.apiUrl
          }
          let apiKey = ''
          if (typeof credentials.apiKey === 'string') {
            apiKey = credentials.apiKey
          }
          let atomKey = ''
          if (typeof credentials.atomKey === 'string') {
            atomKey = credentials.atomKey
          }
          let version = 'auto'
          if (typeof configuration.redmineVersion === 'string') {
            version = configuration.redmineVersion
          }

          const client = new RedmineClient(context.http, {
            apiUrl,
            apiKey,
            atomKey,
            version,
          })
          const providers = getProvidersForVersion(client, version)
          return providers.auth.authenticate({
            credentials: { apiKey, atomKey },
            configuration: { apiUrl },
          })
        },
      })

    if (authenticator.isFailure()) {
      context.contributions.connections.unregisterProfiles()
      void context.host.notifications.error(authenticator.failure.messageKey)
      this.activeContext = null
      return
    }

    const analytics = context.contributions.analytics.register(
      new RedmineAnalyticsSource(),
    )

    if (analytics.isFailure()) {
      context.contributions.connections.unregisterProfiles()
      context.contributions.connections.unregisterAuthenticator(
        'redmine-instance',
      )
      void context.host.notifications.error(analytics.failure.messageKey)
      this.activeContext = null
      return
    }

    context.contributions.dataSources.register(new RedmineDataSource())
    context.contributions.settings.register([], {
      observerTimelineProvider: (request) =>
        readRedmineTimeline(context, request),
    })

    context.contributions.menus.sidebar.register({
      id: 'redmine-sidebar',
      label: 'Redmine',
      icon: 'Layers',
      children: [
        {
          id: 'redmine-issues',
          label: 'Minhas Tarefas',
          href: '/addons/redmine/issues',
          icon: 'ListTodo',
        },
        {
          id: 'redmine-projects',
          label: 'Projetos',
          href: '/addons/redmine/projects',
          icon: 'FolderGit2',
        },
      ],
    })

    context.contributions.menus.timerbar.register({
      id: 'redmine-timerbar-popover',
      type: 'popover',
      icon: 'https://raw.githubusercontent.com/Gustavohps10/redmine-plugin/main/src/icon.png',
      tooltip: 'Redmine (Integração)',
      items: [
        {
          id: 'redmine:open-current-issue',
          label: 'Abrir Tarefa no Navegador',
          icon: 'ExternalLink',
          shortcut: 'Ctrl+Shift+O',
        },
        {
          id: 'redmine:apply-theme',
          label: 'Ativar Tema Redmine (Visual)',
          icon: 'Palette',
        },
      ],
    })

    context.contributions.commands.register(
      'redmine:open-current-issue',
      async () => {
        return { status: 'success' }
      },
    )

    context.contributions.commands.register('redmine:apply-theme', async () => {
      await context.contributions.commands.execute(
        'theme:set',
        'redmine-classic-theme',
      )
      await context.host.notifications.success(
        'Tema Clássico Redmine Ativado!',
        'Redmine Plugin',
      )
      return { status: 'success' }
    })

    context.contributions.themes.register({
      id: 'redmine-classic-theme',
      name: 'Redmine Classic Red',
      description: 'Tema clássico do Redmine (100% de redmine.css).',
      css: REDMINE_CSS,
    })
  }

  deactivate(): void {
    if (!this.activeContext) return

    this.activeContext.contributions.analytics.unregister()
    this.activeContext.contributions.connections.unregisterProfiles()

    this.activeContext.contributions.connections.unregisterAuthenticator(
      'redmine-instance',
    )
    this.activeContext.contributions.themes.unregister('redmine-classic-theme')
    this.activeContext = null
  }
}
