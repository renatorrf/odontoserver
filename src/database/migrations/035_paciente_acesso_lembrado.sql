create table odonto.paciente_acessos_lembrados (
  token_hash char(64) primary key,
  sessao_origem_jwt_id uuid not null,
  credencial_hash char(64) not null,
  expires_at timestamptz not null
);

create index ix_paciente_acessos_lembrados_expira
  on odonto.paciente_acessos_lembrados (expires_at);
