alter table odonto.portal_push_fila
  add column tipo varchar(20) not null default 'agenda',
  add constraint ck_portal_push_fila_tipo check (tipo in ('agenda','pendencia'));

create table odonto.agenda_alertas_finalizacao (
  evento_id uuid not null references odonto.agenda_eventos(id) on delete cascade,
  versao_horario integer not null,
  profissional_id uuid not null references odonto.profissionais(id) on delete cascade,
  criado_em timestamptz not null default now(),
  primary key (evento_id, versao_horario, profissional_id)
);
