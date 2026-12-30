<p align="center">
  <img src="https://raw.githubusercontent.com/Gustavohps10/redmine-plugin/main/src/icon.png" width="96" height="96" alt="Redmine Logo" />
</p>

<h1 align="center">Redmine Plugin para Rastro</h1>

<p align="center">
  <b>Integração oficial e Fonte de Dados Local-First para gestão de tarefas, apontamento de horas e metadados no Rastro App.</b>
</p>

<p align="center">
  <a href="https://github.com/rastrokit"><img src="https://img.shields.io/badge/Rastro%20SDK-%3E%3D0.12.0-blue.svg" alt="rastro SDK" /></a>
  <a href="#"><img src="https://img.shields.io/badge/Capability-dataSource-orange.svg" alt="DataSource" /></a>
  <a href="https://github.com/Gustavohps10/redmine-plugin/releases"><img src="https://img.shields.io/github/v/release/Gustavohps10/redmine-plugin" alt="Version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License" /></a>
</p>

<br/>

<p align="center">
  <img src="https://raw.githubusercontent.com/Gustavohps10/redmine-plugin/main/screenshots/screenshot-1.png" width="100%" alt="Interface da Integração Redmine no Rastro App" />
</p>

<br/>

---

## ⚡ Destaques Rápidos

* 🔄 **Replicação Local-First (RxDB):** Sincronização inteligente e offline-first de tarefas via Atom Feed ou REST API.
* ⏱️ **Apontamentos com 1 Clique:** Envio de horas trabalhadas direto para os chamados do Redmine com categorização de atividades e cálculo preciso UTC.
* 📊 **Metadados Automáticos:** Sincroniza status, prioridades com cores, tipos de tarefas e papéis de membros.
* 🚀 **Timerbar & Sidebar:** Atalhos na interface do Rastro para abrir tarefas no navegador e gerenciar apontamentos.
* 🎨 **Tema Clássico:** Visual oficial do Redmine integrado ao modo Claro e Escuro do Rastro.

---

## Idempotência de Entradas de Tempo

Entradas de tempo enviadas pelo Rastro levam um código curto de correlação de 8 caracteres Base32 (`Implementação de login - R7K2M9W4`, ou apenas `R7K2M9W4` quando sem comentário) no campo de comentários do Redmine. O código fica visível tanto no Redmine quanto ao lado do comentário no Rastro, sem se duplicar em edições. O plugin usa esse código para localizar uma criação cuja resposta se perdeu, respeitando o limite de comentários de cada versão do Redmine (255 caracteres no Redmine 3.4 e 1024 caracteres no Redmine 5.x/6.x).

O core coordena as consultas de correlação; o create do addon faz somente o POST. Falhas transitórias de consulta são repetidas pelo mecanismo de sincronização. Se uma consulta bem-sucedida não encontrar a criação tentada, ou encontrar mais de um registro, o Rastro bloqueia novos POSTs automáticos. Antes de autorizar uma nova criação, confira manualmente se o apontamento já existe no Redmine; uma nova criação autorizada ainda pode duplicar o registro se o original existir, mas não puder ser localizado.

---

O create retorna o registro recebido do Redmine; após PUT confirmado, o addon retorna o ID e o core consulta o estado canônico. Se essa leitura falhar, a recuperação repete somente GET, preservando a edição sem repetir PUT. Horas, comentários e timestamps confirmados pelo servidor substituem os valores locais. A busca usa usuário, tarefa e a data original da tentativa, com paginação e janela de um dia para cada lado. O limite de comentários inclui o marcador e é validado antes da requisição.

Esta revisão usa o SDK 0.12 publicado no npm, com dependência e lockfile atualizados. Os campos de conexão são registrados por perfil em `contributions.connections.registerSchema`, independentemente dos providers de dados.

O pull de apontamentos agora usa obrigatoriamente o contrato de páginas do SDK: `items`, `checkpoint`, `hasMore` e `snapshotId`. O cursor do snapshot detecta mudanças de conteúdo mesmo quando `updated_on` não muda; snapshots incompletos continuam rejeitados. Não há caminho de compatibilidade com o formato anterior de arrays. Apontamentos vinculados apenas a um projeto mantêm a tarefa ausente, sem converter o ID do projeto em ID de issue.

O addon consome o SDK publicado (`@rastrokit/sdk`) e mantém o lockfile alinhado à versão mínima de API para a qual foi compilado. O CLI do SDK grava essa versão em `requiredApiVersion` ao gerar o pacote `.tladdon`. Um build com SDK vinculado localmente é útil para desenvolvimento, mas não substitui a validação da dependência publicada e do lockfile.

O SDK 0.12 organiza o contexto em `core`, `contributions` e `host`. O Redmine registra datasource, menus, comandos e tema em `contributions`, e usa as notificações de `host`. Os IDs de comandos e temas permanecem locais ao addon; o host aplica o namespace e limpa as contribuições ao desativá-lo.

## 🔑 Configurações do Plugin

Configurado nativamente pela interface do Rastro App:

```text
┌───────────────────────────────┬────────────────────────────────────────────────────────┐
│ Campo                         │ O que preencher?                                       │
├───────────────────────────────┼────────────────────────────────────────────────────────┤
│ URL da Instância              │ Ex: https://redmine.suaempresa.com                     │
│ Chave de Acesso à API (REST)  │ Obtenha em: Minha Conta -> Chave de acesso à API       │
│ Chave do Atom (RSS)           │ Obtenha em: Minha Conta -> Chave de acesso Atom        │
└───────────────────────────────┴────────────────────────────────────────────────────────┘
```

---

## 🛠️ Comandos de Desenvolvimento

```bash
# Instalar dependências
yarn install

# Executar testes unitários com Vitest
yarn test

# Compilar o plugin
yarn build

# Validar manifesto do SDK
yarn manifest

# Sincronizar screenshots e links no manifesto
yarn sync
```

---

## 🐳 Ambiente Docker para Testes

Consulte a documentação completa de configuração da matriz multi-versão do Redmine (3.4, 5.1 e 6.0) com Docker em:
[docs/DOCKER_ENVIRONMENT.md](docs/DOCKER_ENVIRONMENT.md)

---

## 🏛️ Decisões de Arquitetura e Engenharia

Para entender em detalhes a estratégia de sincronização híbrida (Atom Feed + REST API em batch), a validação ativa da Atom Key e o design multi-versão, consulte:
* [ARCHITECTURE_DECISIONS.md](ARCHITECTURE_DECISIONS.md) - Decisões arquiteturais fundamentais.
* [docs/SYNC_SCENARIOS.md](docs/SYNC_SCENARIOS.md) - Análise exaustiva de cenários que funcionam, casos de borda e limitações conhecidas.

---

## 🚀 Publicação Automática (CI/CD)

As versões são gerenciadas por Changesets. Envie um changeset junto das alterações para `main`; após os checks, o bot abre o PR de versão. Quando esse PR é integrado, a pipeline compila e empacota o addon, atualiza o manifesto, publica a release e notifica o catálogo oficial.

```bash
yarn changeset
yarn changeset status
```

---

<p align="center">
  <sub>Licenciado sob a <a href="LICENSE">MIT License</a>. Feito para o ecossistema Rastro.</sub>
</p>

## Autenticação e contrato do SDK 0.12

Os pacotes desta revisão usam `capabilities: [auth, dataSource, theme]` e `requiredApiVersion: ">=0.12.0"`, gerado pela CLI na release. `RedmineDataSource` expõe os quatro providers de dados; o addon registra um autenticador de credenciais separado em `context.contributions.connections`. O autenticador valida REST e Atom e devolve identidade externa e credenciais ao core, sem exigir um member na resposta de autenticação.

Credenciais de conexão são coordenadas pelo core. Respostas HTTP passam por validadores que aceitam campos legitimamente nulos ou omitidos do Redmine. O transporte preserva status e mensagens do servidor, inclusive 403. O pull de apontamentos preserva comentários ausentes sem fabricar texto ou correlação.

Referências: [SDK](https://www.rastrokit.dev/docs), [conexões](https://www.rastrokit.dev/docs/apis/connections), [datasources](https://www.rastrokit.dev/docs/capabilities/datasources).

## Published SDK 0.12

This revision uses `@rastrokit/sdk@^0.12.0` from npm with a committed lockfile. Connection profiles, form schemas and authenticators are registered through `contributions.connections`; datasources do not own authentication. The release pipeline generates the new package with `requiredApiVersion: ">=0.12.0"` after Changesets applies the addon version. Existing release metadata remains unchanged until then.
