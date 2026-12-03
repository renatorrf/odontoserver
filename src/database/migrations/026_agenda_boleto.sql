alter table odonto.paciente_financeiro_lancamentos
  add column boleto_operacao_id uuid,
  add column boleto_juros numeric(12,2) not null default 0 check (boleto_juros >= 0),
  add column boleto_banco_id uuid references odonto.bancos(id) on delete restrict;

create unique index uq_odonto_boleto_parcela
  on odonto.paciente_financeiro_lancamentos (empresa_id, boleto_operacao_id, numero_parcela)
  where boleto_operacao_id is not null;

create table odonto.empresa_boleto_cnab (
  empresa_id uuid primary key references odonto.empresas(id) on delete cascade,
  configuracao jsonb not null,
  updated_by uuid references odonto.usuarios(id),
  updated_at timestamptz not null default now()
);
