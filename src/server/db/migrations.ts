import type { Pool } from 'pg';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: '001_initial_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS usuarios (
        id VARCHAR(64) PRIMARY KEY,
        nome VARCHAR(120) NOT NULL,
        email VARCHAR(160) UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role VARCHAR(24) NOT NULL CHECK (role IN ('analista', 'coordenador')),
        canal_teams VARCHAR(120) NOT NULL,
        ativo BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS chamados (
        id VARCHAR(64) PRIMARY KEY,
        jira_key VARCHAR(32) UNIQUE NOT NULL,
        chatwoot_conversation_id VARCHAR(64) NOT NULL DEFAULT '',
        titulo TEXT NOT NULL,
        cliente VARCHAR(140) NOT NULL,
        circuito VARCHAR(80) NOT NULL DEFAULT '',
        operadora VARCHAR(80) NOT NULL DEFAULT '',
        prioridade VARCHAR(20) NOT NULL CHECK (prioridade IN ('Crítico', 'Atenção', 'Normal')),
        analista_responsavel VARCHAR(120),
        protocolo_relatado VARCHAR(80),
        protocolo_verificado VARCHAR(80),
        evidencia_verificada BOOLEAN NOT NULL DEFAULT FALSE,
        evidencia_origem VARCHAR(32),
        evidencia_referencia TEXT,
        evidencia_validada_por VARCHAR(120),
        evidencia_validada_em TIMESTAMPTZ,
        vinculo_ambiguo BOOLEAN NOT NULL DEFAULT FALSE,
        sla_consumido_percent INTEGER NOT NULL DEFAULT 0,
        sla_vence_em TIMESTAMPTZ NOT NULL,
        abertura_em TIMESTAMPTZ NOT NULL,
        ultima_atualizacao_jira TIMESTAMPTZ NOT NULL,
        ultima_msg_chatwoot TIMESTAMPTZ NOT NULL,
        jira_url TEXT,
        chatwoot_url TEXT,
        em_fila_urgencia BOOLEAN NOT NULL DEFAULT TRUE,
        periodo VARCHAR(16) NOT NULL DEFAULT 'turno',
        incidente_jira_encerrado BOOLEAN NOT NULL DEFAULT FALSE,
        version INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS regras_qa (
        id VARCHAR(32) PRIMARY KEY,
        versao VARCHAR(20) NOT NULL,
        vigencia_inicio DATE NOT NULL,
        vigencia_fim DATE,
        nome VARCHAR(160) NOT NULL,
        condicao_deteccao TEXT NOT NULL,
        prioridades_aplicaveis JSONB NOT NULL,
        clientes_aplicaveis JSONB NOT NULL,
        operadoras_aplicaveis JSONB NOT NULL,
        prazo_reconhecimento_min INTEGER NOT NULL,
        prazo_tratamento_min INTEGER NOT NULL,
        intervalo_cobranca_min INTEGER NOT NULL,
        limite_cobrancas INTEGER NOT NULL,
        matriz_escalonamento TEXT NOT NULL,
        escalar_para_perfil VARCHAR(24) NOT NULL DEFAULT 'Coordenador',
        criterio_resolucao TEXT NOT NULL,
        ativa BOOLEAN NOT NULL DEFAULT TRUE,
        disparos_turno INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS alertas_desvio (
        id VARCHAR(64) PRIMARY KEY,
        chamado_id VARCHAR(64) NOT NULL REFERENCES chamados(id) ON DELETE CASCADE,
        dedup_key VARCHAR(160) UNIQUE NOT NULL,
        regra_id VARCHAR(32) NOT NULL REFERENCES regras_qa(id),
        regra_versao VARCHAR(20) NOT NULL,
        tipo_desvio VARCHAR(60) NOT NULL,
        resumo_curto VARCHAR(200) NOT NULL,
        descricao_completa TEXT NOT NULL,
        criticidade VARCHAR(20) NOT NULL,
        fatos_registrados JSONB NOT NULL DEFAULT '[]'::jsonb,
        inferencia_llm TEXT NOT NULL DEFAULT '',
        informacao_ausente TEXT NOT NULL DEFAULT '',
        status VARCHAR(24) NOT NULL CHECK (status IN ('ativo', 'reconhecido', 'adiado', 'resolvido')),
        criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        adiado_ate TIMESTAMPTZ,
        justificativa_adiamento TEXT,
        resolvido_por VARCHAR(120),
        resolvido_em TIMESTAMPTZ,
        version INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS acionamentos_teams (
        id VARCHAR(64) PRIMARY KEY,
        chamado_id VARCHAR(64) NOT NULL REFERENCES chamados(id) ON DELETE CASCADE,
        alerta_id VARCHAR(64) NOT NULL REFERENCES alertas_desvio(id) ON DELETE CASCADE,
        analista_destinatario VARCHAR(120) NOT NULL,
        teams_conversation_id VARCHAR(160) NOT NULL,
        teams_message_id VARCHAR(160),
        estado VARCHAR(40) NOT NULL CHECK (estado IN (
          'Aguardando resposta',
          'Reconhecido',
          'Aguardando esclarecimento',
          'Em tratamento',
          'Aguardando atualização',
          'Escalado',
          'Resolvido'
        )),
        delivery_state VARCHAR(32) NOT NULL DEFAULT 'solicitada',
        enviado_em TIMESTAMPTZ NOT NULL,
        prazo_reconhecimento_em TIMESTAMPTZ NOT NULL,
        prazo_tratamento_em TIMESTAMPTZ NOT NULL,
        ultima_cobranca_texto TEXT NOT NULL,
        ultima_cobranca_em TIMESTAMPTZ NOT NULL,
        ultima_resposta_texto TEXT,
        ultima_resposta_autor VARCHAR(120),
        ultima_resposta_em TIMESTAMPTZ,
        providencia_relatada TEXT,
        proxima_atualizacao_em TIMESTAMPTZ,
        proxima_atualizacao_label VARCHAR(160) NOT NULL DEFAULT '—',
        proxima_execucao_monitor TIMESTAMPTZ NOT NULL,
        nivel_escalonamento SMALLINT NOT NULL DEFAULT 0,
        tentativas_cobranca INTEGER NOT NULL DEFAULT 1,
        acao_sugerida VARCHAR(80) NOT NULL DEFAULT 'Inspecionar',
        version INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS acionamento_eventos (
        id VARCHAR(64) PRIMARY KEY,
        acionamento_id VARCHAR(64) NOT NULL REFERENCES acionamentos_teams(id) ON DELETE CASCADE,
        hora TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        hora_label VARCHAR(32) NOT NULL,
        origem VARCHAR(60) NOT NULL,
        autor VARCHAR(120) NOT NULL,
        texto TEXT NOT NULL,
        tipo VARCHAR(24) NOT NULL,
        delivery_state VARCHAR(32),
        external_id VARCHAR(160)
      );

      CREATE TABLE IF NOT EXISTS correlacoes_mensagens (
        id VARCHAR(64) PRIMARY KEY,
        chatwoot_account_id VARCHAR(64) NOT NULL,
        chatwoot_conversation_id VARCHAR(64) NOT NULL,
        chatwoot_message_id VARCHAR(64) NOT NULL,
        mensagem_texto_resumo TEXT NOT NULL,
        chamado_id VARCHAR(64) REFERENCES chamados(id) ON DELETE SET NULL,
        chamado_key VARCHAR(32),
        metodo_associacao VARCHAR(48) NOT NULL,
        evidencias JSONB NOT NULL DEFAULT '[]'::jsonb,
        estado_confirmacao VARCHAR(32) NOT NULL CHECK (estado_confirmacao IN ('confirmada', 'pendente_confirmacao', 'rejeitada')),
        candidatos JSONB NOT NULL DEFAULT '[]'::jsonb,
        criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        confirmado_por VARCHAR(120),
        confirmado_em TIMESTAMPTZ,
        UNIQUE (chatwoot_conversation_id, chatwoot_message_id)
      );

      CREATE TABLE IF NOT EXISTS outbox_acoes_externas (
        id VARCHAR(64) PRIMARY KEY,
        destino VARCHAR(24) NOT NULL CHECK (destino IN ('teams', 'jira', 'chatwoot')),
        operacao VARCHAR(64) NOT NULL,
        chamado_id VARCHAR(64) NOT NULL REFERENCES chamados(id) ON DELETE CASCADE,
        chamado_key VARCHAR(32) NOT NULL,
        acionamento_id VARCHAR(64) REFERENCES acionamentos_teams(id) ON DELETE SET NULL,
        payload JSONB NOT NULL,
        estado VARCHAR(32) NOT NULL CHECK (estado IN ('solicitada', 'em_processamento', 'confirmada_externamente', 'falha', 'resultado_desconhecido')),
        tentativas INTEGER NOT NULL DEFAULT 0,
        max_tentativas INTEGER NOT NULL DEFAULT 5,
        proxima_tentativa TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        erro TEXT,
        external_id VARCHAR(160),
        idempotency_key VARCHAR(160) UNIQUE NOT NULL,
        criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS llm_jobs (
        id VARCHAR(64) PRIMARY KEY,
        chamado_key VARCHAR(32) NOT NULL,
        acionamento_id VARCHAR(64),
        autor VARCHAR(120) NOT NULL,
        mensagem TEXT NOT NULL,
        status VARCHAR(24) NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
        resultado_llm JSONB,
        resultado_fallback JSONB,
        erro TEXT,
        latencia_ms INTEGER,
        criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS eventos_externos_dedup (
        dedup_key VARCHAR(200) PRIMARY KEY,
        origem VARCHAR(32) NOT NULL,
        status VARCHAR(20) NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
        erro TEXT,
        criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS janelas_manutencao (
        id VARCHAR(64) PRIMARY KEY,
        operadora VARCHAR(80) NOT NULL,
        circuito VARCHAR(80) NOT NULL,
        inicio_em TIMESTAMPTZ NOT NULL,
        fim_em TIMESTAMPTZ NOT NULL,
        descricao TEXT NOT NULL,
        suprimir_alertas BOOLEAN NOT NULL DEFAULT TRUE
      );

      CREATE TABLE IF NOT EXISTS escala_plantao (
        id VARCHAR(64) PRIMARY KEY,
        nome VARCHAR(120) NOT NULL,
        email VARCHAR(160) NOT NULL,
        perfil VARCHAR(32) NOT NULL,
        role_sistema VARCHAR(24) NOT NULL,
        turno VARCHAR(80) NOT NULL,
        status VARCHAR(32) NOT NULL,
        canal_teams VARCHAR(120) NOT NULL
      );

      CREATE TABLE IF NOT EXISTS passagem_turno (
        id INTEGER PRIMARY KEY DEFAULT 1,
        turno_origem VARCHAR(80) NOT NULL,
        turno_destino VARCHAR(80) NOT NULL,
        responsavel_atual VARCHAR(120) NOT NULL,
        proximo_plantonista VARCHAR(120) NOT NULL,
        coordenador VARCHAR(120) NOT NULL,
        observacoes TEXT NOT NULL DEFAULT '',
        atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS integracoes_estado (
        id VARCHAR(32) PRIMARY KEY,
        nome VARCHAR(80) NOT NULL,
        estado_operacional VARCHAR(32) NOT NULL,
        ultima_sincronizacao_ok TIMESTAMPTZ,
        ultima_execucao_monitoramento TIMESTAMPTZ,
        erros_consecutivos INTEGER NOT NULL DEFAULT 0,
        ultimo_erro TEXT
      );

      CREATE TABLE IF NOT EXISTS monitor_locks (
        lock_name VARCHAR(64) PRIMARY KEY,
        locked_by VARCHAR(120) NOT NULL,
        locked_until TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auditoria_acoes (
        id VARCHAR(64) PRIMARY KEY,
        hora TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ator VARCHAR(120) NOT NULL,
        perfil VARCHAR(24) NOT NULL,
        entidade VARCHAR(80) NOT NULL,
        acao VARCHAR(100) NOT NULL,
        detalhe TEXT NOT NULL,
        aceita BOOLEAN NOT NULL DEFAULT TRUE
      );

      CREATE INDEX IF NOT EXISTS idx_chamados_urgencia ON chamados(em_fila_urgencia, prioridade);
      CREATE INDEX IF NOT EXISTS idx_alertas_status ON alertas_desvio(status);
      CREATE INDEX IF NOT EXISTS idx_acionamentos_monitor ON acionamentos_teams(estado, proxima_execucao_monitor);
      CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_acoes_externas(estado, proxima_tentativa);
      CREATE INDEX IF NOT EXISTS idx_correlacoes_conv ON correlacoes_mensagens(chatwoot_conversation_id, estado_confirmacao);
      CREATE INDEX IF NOT EXISTS idx_auditoria_hora ON auditoria_acoes(hora DESC);
    `,
  },
  {
    version: 2,
    name: '002_durable_inbox_and_llm_metrics',
    sql: `
      ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS teams_user_id VARCHAR(160);
      ALTER TABLE escala_plantao ADD COLUMN IF NOT EXISTS teams_user_id VARCHAR(160);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_usuarios_teams_user
        ON usuarios(teams_user_id) WHERE teams_user_id IS NOT NULL;

      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS inbox_event_id VARCHAR(64);
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS task_type VARCHAR(32) NOT NULL DEFAULT 'teams_reply';
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS contexto_prompt TEXT;
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS prompt_versao VARCHAR(32);
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS schema_versao VARCHAR(32);
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS modelo_config JSONB;
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS done_reason VARCHAR(64);
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS eval_count INTEGER;
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS prompt_eval_count INTEGER;
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS fila_espera_ms INTEGER;
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS inferencia_ms INTEGER;
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS locked_by VARCHAR(120);
      ALTER TABLE llm_jobs ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;

      CREATE TABLE IF NOT EXISTS inbox_eventos (
        id VARCHAR(64) PRIMARY KEY,
        dedup_key VARCHAR(200) UNIQUE NOT NULL,
        origem VARCHAR(32) NOT NULL CHECK (origem IN ('teams', 'chatwoot', 'n8n')),
        chamado_id VARCHAR(64) REFERENCES chamados(id) ON DELETE SET NULL,
        chamado_key VARCHAR(32),
        acionamento_id VARCHAR(64) REFERENCES acionamentos_teams(id) ON DELETE SET NULL,
        teams_conversation_id VARCHAR(160),
        teams_reply_to_id VARCHAR(160),
        external_message_id VARCHAR(160) NOT NULL,
        sender_name VARCHAR(120) NOT NULL,
        sender_external_id VARCHAR(160),
        raw_payload JSONB NOT NULL,
        context_snapshot JSONB,
        llm_job_id VARCHAR(64),
        estado VARCHAR(40) NOT NULL CHECK (estado IN (
          'recebido',
          'aguardando_inferencia',
          'inferencia_concluida',
          'aplicado',
          'rejeitado',
          'falha'
        )),
        locked_by VARCHAR(120),
        locked_until TIMESTAMPTZ,
        tentativas INTEGER NOT NULL DEFAULT 0,
        erro TEXT,
        recebido_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        aplicado_em TIMESTAMPTZ,
        atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_inbox_estado_lock
        ON inbox_eventos(estado, locked_until, recebido_em);
      CREATE INDEX IF NOT EXISTS idx_llm_jobs_status_lock
        ON llm_jobs(status, locked_until, criado_em);
    `,
  },
];

export async function runMigrations(pool: Pool): Promise<number[]> {
  const client = await pool.connect();
  const applied: number[] = [];

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const res = await client.query<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version ASC',
    );
    const existing = new Set(res.rows.map((r) => r.version));

    for (const m of MIGRATIONS) {
      if (existing.has(m.version)) continue;
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name) VALUES ($1, $2)',
          [m.version, m.name],
        );
        await client.query('COMMIT');
        applied.push(m.version);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
    return applied;
  } finally {
    client.release();
  }
}
