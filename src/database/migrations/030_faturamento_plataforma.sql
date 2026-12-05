create table odonto.saas_planos (
  id uuid primary key default gen_random_uuid(),
  nome varchar(100) not null unique,
  valor_centavos integer not null check (valor_centavos > 0),
  ativo boolean not null default true
);

create table odonto.saas_assinaturas (
  empresa_id uuid primary key references odonto.empresas(id),
  plano_id uuid not null references odonto.saas_planos(id),
  ciclo text not null check (ciclo in ('mensal', 'anual')),
  proximo_vencimento date not null,
  dia_vencimento integer not null check (dia_vencimento between 1 and 31),
  ativo boolean not null default true
);

create table odonto.saas_auditoria (
  id bigserial primary key,
  ator text not null,
  acao text not null,
  detalhes jsonb not null,
  created_at timestamptz not null default now()
);

create table odonto.saas_cobrancas (
  id uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references odonto.empresas(id),
  competencia date not null check (extract(day from competencia) = 1),
  vencimento date not null,
  plano_nome varchar(100) not null,
  valor_centavos integer not null check (valor_centavos > 0),
  link text check (link is null or left(link,8) = 'https://'),
  pago_em date,
  referencia varchar(180),
  created_at timestamptz not null default now(),
  unique (empresa_id, competencia)
);
