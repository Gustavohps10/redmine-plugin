# @timelapse/redmine-plugin

## 0.14.10

### Patch Changes

- ebe0781: Update @rastrokit/sdk to ^0.24.0 and
  equiredApiVersion to >=0.24.0.

## 0.14.9

### Patch Changes

- 93868c7: Report time entry requests that Redmine refuses for lack of permission as they are, without pausing every account on the same server.

## 0.14.8

### Patch Changes

- 3cb9287: Update `@rastrokit/sdk` to `^0.23.0` and `requiredApiVersion` to `>=0.23.0`.

## 0.14.7

### Patch Changes

- cdafe2e: Replace `[mc:<UUID>]` comment correlation markers with an 8-character Crockford Base32 short code (`Comment - R7K2M9W4` or `R7K2M9W4`), prevent duplication on comment edits, ignore ordinary 8-character words, and enforce version-aware comment length limits (255 chars on Redmine 3.4, 1024 chars on Redmine 5.x/6.x).

## 0.14.6

### Patch Changes

- 9d2637e: Implement zero-config participation custom field auto-discovery, tighten sync request budgets, share 403/429 origin cooldowns silently without surfacing CF noise, and harden observer and pagination behavior.

## 0.14.5

### Patch Changes

- 858f587: Add short-lived in-memory caches for current user, observer timeline queries, and correlation lookups, and activate a client-side HTTP 429 cooldown with Retry-After handling when rate-limited or receiving burst 403 responses from proxies/WAFs.
- 1986cae: Update @rastrokit/sdk dependency to ^0.22.0.

## 0.14.4

### Patch Changes

- d0bc7cf: Update @rastrokit/sdk dependency to ^0.21.0.

## 0.14.3

### Patch Changes

- 8aa883b: Temporarily remove the Redmine sidebar menu registration until dedicated views are ready.

## 0.14.2

### Patch Changes

- 4eccd1a: Sign the catalog receipt embedded in official release packages so the desktop can verify the addon tier and files.

## 0.14.1

### Patch Changes

- 9192dd5: Atualiza @rastrokit/sdk e
  equiredApiVersion para >=0.20.0.

## 0.14.0

### Minor Changes

- 34749ca: Capture Redmine task creations, journal notes, status changes, and time entries from the activity feed and time-entry list. Preserve the facts available in each journal for display and agent context.

## 0.13.1

### Patch Changes

- 9ef1264: Upgrade `@rastrokit/sdk` to `^0.18.0`.

## 0.13.0

### Minor Changes

- 8c25407: Declare explicit connection profile capabilities (`['dataSource', 'analytics']`) on `redmine-instance` and upgrade `@rastrokit/sdk` to `^0.17.0`.

## 0.12.2

### Patch Changes

- bd53da4: Atualiza dependência `@rastrokit/sdk` para `^0.16.0`.

## 0.12.1

### Patch Changes

- 8abfdd7: Atualiza o nome exibido do produto para Rastro.

## 0.12.0

### Minor Changes

- cfebdb4: Implement declarative Phase 3 analytical sync strategies, server-derived issue checkpoints, and canonical date selection mapping across Redmine 3.4, 5.1, and 6.0.

  - Declare `modes: ['snapshot', 'changes']` and `changes: { deletions: 'none' }` on `redmine_issues`, computing `checkpoint` exclusively from observed server `updated_date` timestamps, applying inclusive `updated_on >= checkpoint` with deterministic `sort=id:asc` and explicit filter intersection, and failing loudly if `total_count` changes mid-delta.
  - Declare `windowRescan: { dateColumn: 'date' }` on `redmine_time_entries` (`spent_on` scope only, never sending ignored `updated_on`/`created_on`), keep all remaining datasets (including `redmine_issue_discovery`) on explicit `snapshot` mode, remove legacy `filters.date_range` in favor of `selection: { dateRange, project }`, remove unused CSV helper code, and run Docker integration tests sequentially via `--no-file-parallelism`.

- cfebdb4: Replace analytical CSV extraction with bounded native JSON datasets, connection-owned continuations, explicit traversal/coverage metadata and native custom field identities. Require project/task scopes where the provider API does; propagate permission and page failures without silently returning truncated data or scanning memberships.

  Reuse Atom parsing for limited issue discovery followed by REST batch enrichment, and isolate analytical HTTP concurrency, queue, timeout and accepted payload budgets from personal clients. Fix in-flight key collisions caused by query separators. Multi-page Redmine scans remain unverified; unstable Redmine 3.4 pages fail explicitly.

  Add an opt-in additive enterprise Docker fixture and validate the three-version matrix. Dataset IDs are now redmine_time_entries and redmine_issues, without legacy aliases. Release the updated SDK before distributing the addon.

- cfebdb4: Register the independent analytics capability using the new SDK contract and separate the provider, catalog, filter resolution and dataset implementations from the personal datasource. Scope filter caches to each Redmine client.

  Existing extraction paths declare unverified snapshot coverage and reject unsupported execution modes or cursors. Release the SDK containing the new analytics contribution before distributing this addon; local validation uses the officially linked SDK.

### Patch Changes

- cfebdb4: Respeita o prazo informado pelo Redmine após uma resposta 429, limita as novas tentativas de leitura analítica e subdivide intervalos de apontamentos no Redmine 3.4 com validação de identidade global.

## 0.11.3

### Patch Changes

- 4e62776: Aceita `description: null` nas respostas de tarefas do Redmine, representando ausência de descrição. Corrige `HTTP_RESPONSE_INVALID` na busca por ID e em páginas de pesquisa que contenham essas tarefas, preservando a rejeição de tipos inválidos.

  Atualiza os seletores de configuração para `source.kind: static` e mantém o SDK via portal local durante o desenvolvimento, sem exigir sua publicação.

- 9b8b2a1: Reduz requisicoes redundantes ao Redmine: coalescencia de GETs identicos em voo (InFlightRequests), cache de metadados e enriquecimento de tarefas restrito aos stubs do feed Atom.

## 0.11.2

### Patch Changes

- aa824d9: Propaga falhas ao buscar atividades, status, prioridades ou trackers em `RedmineMetadataProvider` em vez de retornar listas vazias silenciosamente.

## 0.11.1

### Patch Changes

- 9e30347: Atualiza o SDK para 0.13.0 e adota FetchHttpClient nativo do contexto.

## 0.11.0

### Minor Changes

- 51dba99: Use the published SDK 0.12 with an updated dependency and lockfile. Register account input schemas through contributions.connections.registerSchema, independently of datasource providers, and handle rejected schema registration before activating addon features. The official SDK CLI generates packages requiring API >=0.12.0; the release pipeline updates the manifest after the addon version is applied.

## 0.10.0

### Minor Changes

- c178f95: Declare the `auth` capability and SDK API requirement >=0.11.0. Register connection profiles independently of the datasource and clean them up during deactivation. This local preparation must consume the published SDK 0.11 dependency and regenerated lockfile before distribution.

## 0.9.0

### Minor Changes

- 6cac943: Adopt SDK 0.10.0 and require host API >=0.10.0 with canonical addon capabilities and connection authentication contracts.

## 0.8.2

### Patch Changes

- a097c35: Atualiza compatibilidade para a versão 0.9.0 do SDK (@mr-tick/sdk) e manifest com requiredApiVersion '>=0.9.0'.

## 0.8.1

### Patch Changes

- 0573511: update @mr-tick/sdk to 0.8.1 and bump compatibility

## 0.8.0

### Minor Changes

- 069d348: Consume the published Mr. Tick SDK 0.8.0 and migrate addon registrations and commands to contributions, with notifications under host. Clear the retained context on deactivation while preserving local command and theme IDs and existing Redmine provider behavior. The release package requires API 0.8.0 or newer, as generated by the official SDK toolkit.

## 0.7.2

### Patch Changes

- f10f9a1: Atualiza a dependência para o SDK 0.7 publicado e recompila o addon com o contrato atual de API.

## 0.7.1

### Patch Changes

- 10cfa2c: Expor suporte oficial a Temas (theme e tema) nas categorias e tags do manifesto do Redmine Plugin.

## 0.7.0

### Minor Changes

- 184c78a: Adopt the required SDK snapshot page contract for time-entry pulls. Revisit changes to existing entries even when Redmine returns the same updated_on timestamp, using complete validated snapshots and stateless cursors. This release requires the updated SDK and host contract; no branch for the previous pull format remains.

  Represent project-only entries with no issue association. Preserve that association when editing hours or comments, and reject creation without an explicit issue before making an HTTP write.

### Patch Changes

- 184c78a: Return Redmine's canonical stored state after time-entry creation and confirm updates by their ID immediately after a successful PUT. Read updated canonical state separately through findById so the core can retain confirmed writes and retry only GET after read failures. Reconcile lost create responses by the exact correlation marker, filtering the original user, issue and date window with pagination. Validate the complete comment length before writing and preserve remote HTTP errors. Creation orchestration belongs to the core so the provider does not repeat correlation lookups.

  Read complete paginated time-entry snapshots before filtering and sorting by the pull cursor. Reject inconsistent pages instead of acknowledging partial listings. Cover remote ordering, timestamp ties, updates beyond the third page and transient/inconsistent pages through connector E2E tests over loopback HTTP. The standard Redmine API does not implement the SDK optional atomic conditional update guarantee.

  Require complete validated snapshots for correlation recovery as well as ordinary pulls. Never conclude absence or uniqueness from a truncated, duplicated or inconsistent page; retain original failures and reject ambiguous correlation matches before remote writes.

## 0.6.0

### Minor Changes

- 5c44356: Adiciona suporte a busca de tarefas por lote de IDs e termo de pesquisa no método findAll, e amplia a janela de histórico para enriquecimento de tarefas com apontamentos recentes.

### Patch Changes

- 3b98479: Otimiza sincronização de tarefas e apontamentos eliminando overhead de requisições no Atom, limitando paginação de time entries e incorporando com cache tarefas onde o usuário apontou horas recentemente (suporte/revisão) para garantir exibição de título e metadados.

## 0.5.2

### Patch Changes

- 1310a65: Corrigir validação de chave Atom via verificação de self-link em /issues/changes.atom e unificar sincronização REST com descoberta de tarefas no feed Atom

## 0.5.1

### Patch Changes

- 9fb248b: fix(schema): remove campo metadataMappings do getConnectionSchema

  O campo `metadataMappings` (type: 'mapping') foi removido do schema de conexão inicial
  pois custom fields e metadados do Redmine só podem ser descobertos após autenticação
  via API REST. O mapeamento agora é configurado pós-conexão diretamente no painel de
  instâncias da conexão ativa.

## 0.5.0

### Minor Changes

- a414011: feat: desacopla custom fields com descoberta dinâmica a partir de issues sem dependência de privilégios de admin, adiciona suporte a getMappingFields e atualiza @mr-tick/sdk para ^0.5.0
- 642b996: refactor: substitui tabelas estáticas de IDs numéricos por resolução semântica dinâmica de metadados (atividades e status) e adiciona medição de latência real de rede no teste de conexão

## 0.4.1

### Patch Changes

- 5c260d2: Torna a validação da chave do feed Atom estritamente obrigatória na autenticação, rejeitando chaves vazias ou inválidas.

## 0.4.0

### Minor Changes

- a6ae6d9: Adiciona validação ativa da Atom Key na estratégia de autenticação e enriquecimento completo de tarefas via REST API (por lista de IDs) na sincronização incremental.

## 0.3.0

### Minor Changes

- f662bf3: Adiciona suporte multi-versão ao Redmine (3.4, 5.0 e 6.0), organização modular de pastas em datasource/versions, matriz de testes de integração com Docker e pipeline de CI/CD automatizada no GitHub Actions.

## 0.2.0

### Minor Changes

- efbe45d: Modernização da arquitetura do conector Redmine para alinhamento com @mr-tick/sdk >= 0.4.0, configuração de suíte de testes unitários com Vitest e documentação do ambiente Docker para Redmine 3.4.

## 1.0.1

### Patch Changes

- Update SDK compatibility

## 1.0.0

### Major Changes

- dddd2ee: Initial Release
