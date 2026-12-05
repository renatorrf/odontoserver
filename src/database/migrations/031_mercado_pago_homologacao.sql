create table odonto.saas_checkout_teste (
  cobranca_id uuid primary key references odonto.saas_cobrancas(id),
  preferencia_id text not null unique,
  checkout_url text not null,
  criado_por text not null,
  criado_em timestamptz not null default now(),
  pagamento_id text unique,
  confirmado_em timestamptz
);
