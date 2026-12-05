alter table odonto.empresas add column slug varchar(60) unique;

create table odonto.identidade_clinica (
  empresa_id uuid primary key references odonto.empresas(id),
  identidade jsonb not null,
  updated_at timestamptz not null default now()
);

create table odonto.plataforma_convites (
  token_hash text primary key,
  empresa_id uuid not null references odonto.empresas(id),
  expira_em timestamptz not null,
  utilizado_em timestamptz
);
create index on odonto.plataforma_convites (empresa_id);

create table odonto.plataforma_auditoria (
  id bigserial primary key,
  empresa_id uuid not null references odonto.empresas(id),
  ator text not null,
  acao text not null,
  detalhes jsonb not null default '{}',
  created_at timestamptz not null default now()
);
