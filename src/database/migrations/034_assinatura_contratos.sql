create table odonto.assinaturas_contratos (
  id uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references odonto.empresas(id),
  paciente_id uuid not null references odonto.pacientes(id),
  agendamento_id uuid references odonto.agenda_eventos(id) on delete set null,
  modelo_id text not null,
  documento jsonb not null,
  token_hash char(64) not null unique,
  pin_hash char(64),
  tentativas smallint not null default 0,
  expira_em timestamptz not null,
  revogado_em timestamptz,
  criado_por uuid references odonto.usuarios(id) on delete set null,
  criado_em timestamptz not null default now(),
  assinado_em timestamptz,
  pdf bytea,
  pdf_sha256 char(64),
  check ((assinado_em is null and pdf is null and pdf_sha256 is null)
      or (assinado_em is not null and pdf is not null and pdf_sha256 is not null))
);

create index ix_assinaturas_contratos_paciente
  on odonto.assinaturas_contratos (empresa_id, paciente_id, assinado_em desc) where assinado_em is not null;
create index ix_assinaturas_contratos_agendamento
  on odonto.assinaturas_contratos (empresa_id, agendamento_id, modelo_id) where assinado_em is null;
