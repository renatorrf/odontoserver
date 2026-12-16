alter table odonto.portal_push_inscricoes alter column empresa_id drop not null;

update odonto.portal_push_inscricoes set empresa_id=null where perfil='paciente';

alter table odonto.portal_push_inscricoes add constraint ck_portal_push_escopo
  check ((perfil='paciente' and empresa_id is null) or (perfil='dentista' and empresa_id is not null));
