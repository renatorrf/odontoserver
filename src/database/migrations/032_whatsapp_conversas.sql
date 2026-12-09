create table odonto.whatsapp_mensagens (
  empresa_id uuid not null references odonto.empresas(id),
  telefone_id text not null,
  mensagem_id text not null,
  contato text not null,
  direcao text not null check (direcao in ('recebida', 'enviada')),
  tipo text not null,
  corpo text,
  ocorrido_em timestamptz not null,
  usuario_id uuid references odonto.usuarios(id),
  primary key (empresa_id, telefone_id, mensagem_id)
);
create index on odonto.whatsapp_mensagens (empresa_id, telefone_id, contato, ocorrido_em desc);

create table odonto.whatsapp_entregas (
  empresa_id uuid not null references odonto.empresas(id),
  telefone_id text not null,
  mensagem_id text not null,
  status text not null check (status in ('sent','delivered','read','failed')),
  ocorrido_em timestamptz not null,
  primary key (empresa_id, telefone_id, mensagem_id, status)
);
