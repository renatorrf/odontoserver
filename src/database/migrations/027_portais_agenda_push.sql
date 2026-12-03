alter table odonto.agenda_eventos
  add column paciente_confirmou_em timestamptz,
  add column profissional_confirmou_em timestamptz,
  add column profissional_atraso_minutos integer check (profissional_atraso_minutos between 1 and 240),
  add column solicitacao_troca_em timestamptz,
  add column ausencia_profissional boolean not null default false,
  add column versao_horario integer not null default 1;

create function odonto.revisar_confirmacoes_agenda() returns trigger language plpgsql as $$
begin
  if row(new.inicio_em,new.fim_em,new.profissional_id,new.paciente_id,new.dia_inteiro)
     is distinct from row(old.inicio_em,old.fim_em,old.profissional_id,old.paciente_id,old.dia_inteiro) then
    new.versao_horario := old.versao_horario + 1;
    new.paciente_confirmou_em := null;
    new.profissional_confirmou_em := null;
    new.profissional_atraso_minutos := null;
    new.solicitacao_troca_em := null;
  end if;
  return new;
end;
$$;

create trigger tg_odonto_revisar_confirmacoes_agenda
before update on odonto.agenda_eventos for each row
execute procedure odonto.revisar_confirmacoes_agenda();

create table odonto.agenda_propostas_horario (
  id uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references odonto.empresas(id),
  agenda_evento_id uuid not null references odonto.agenda_eventos(id) on delete cascade,
  versao_horario integer not null,
  inicio_em timestamptz not null,
  fim_em timestamptz not null,
  motivo varchar(160),
  status varchar(16) not null default 'pendente' check (status in ('pendente','aceita','recusada','substituida')),
  created_by uuid not null references odonto.usuarios(id),
  created_at timestamptz not null default now(),
  respondido_em timestamptz,
  respondido_por uuid references odonto.usuarios(id),
  check (fim_em > inicio_em)
);

create unique index uq_odonto_agenda_proposta_pendente
  on odonto.agenda_propostas_horario(empresa_id,agenda_evento_id) where status='pendente';

create table odonto.portal_push_inscricoes (
  id uuid primary key default gen_random_uuid(),
  empresa_id uuid not null references odonto.empresas(id) on delete cascade,
  usuario_id uuid not null references odonto.usuarios(id) on delete cascade,
  perfil varchar(16) not null check (perfil in ('dentista','paciente')),
  endpoint varchar(2048) not null unique,
  p256dh varchar(100) not null,
  segredo varchar(32) not null
);

create index ix_odonto_portal_push_usuario on odonto.portal_push_inscricoes(empresa_id,usuario_id,perfil);

create table odonto.portal_push_fila (
  id bigserial primary key,
  inscricao_id uuid not null references odonto.portal_push_inscricoes(id) on delete cascade,
  evento_id uuid references odonto.agenda_eventos(id) on delete cascade,
  versao_horario integer,
  mensagem varchar(160) not null,
  expira_em timestamptz not null default now() + interval '12 hours',
  tentar_em timestamptz not null default now(),
  tentativas integer not null default 0
);

create index ix_odonto_portal_push_fila_tentar on odonto.portal_push_fila(tentar_em);
