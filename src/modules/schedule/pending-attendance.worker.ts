import { query } from '../../database/pool';
import { processPushQueue, pushPublicKey } from '../portal-push/push.service';
import { pendingAttendanceSql } from './pending-attendance';

export async function queuePendingAttendanceAlerts(): Promise<number> {
  if (!pushPublicKey()) return 0;
  // A recent lookback tolerates worker downtime without sending the old backlog.
  const result = await query(`with candidates as (
    select ae.id,ae.versao_horario,ae.profissional_id
    from odonto.agenda_eventos ae
    join odonto.empresas e on e.id=ae.empresa_id and e.ativo
    join odonto.profissionais pr on pr.id=ae.profissional_id and pr.empresa_id=ae.empresa_id and pr.status='ativo'
    join odonto.usuarios u on u.id=pr.usuario_id and u.ativo
    where ${pendingAttendanceSql} and ae.fim_em>now()-interval '24 hours'
      and exists (select 1 from odonto.usuario_empresas ue
        where ue.usuario_id=u.id and ue.empresa_id=e.id and ue.perfil='dentista' and ue.ativo)
      and exists (select 1 from odonto.portal_push_inscricoes s
        where s.usuario_id=u.id and s.empresa_id=e.id and s.perfil='dentista')
      and not exists (select 1 from odonto.agenda_alertas_finalizacao n
        where n.evento_id=ae.id and n.versao_horario=ae.versao_horario and n.profissional_id=ae.profissional_id)
    order by ae.fim_em,ae.id limit 50
    for update of ae skip locked
  ), marked as (
    insert into odonto.agenda_alertas_finalizacao (evento_id,versao_horario,profissional_id)
    select id,versao_horario,profissional_id from candidates on conflict do nothing
    returning evento_id,versao_horario,profissional_id
  )
  insert into odonto.portal_push_fila (inscricao_id,evento_id,versao_horario,mensagem,expira_em,tipo)
    select s.id,m.evento_id,m.versao_horario,$1,least(ae.fim_em+interval '24 hours',now()+interval '12 hours'),'pendencia'
    from marked m join odonto.agenda_eventos ae on ae.id=m.evento_id
    join odonto.profissionais pr on pr.id=m.profissional_id and pr.empresa_id=ae.empresa_id
    join odonto.portal_push_inscricoes s on s.usuario_id=pr.usuario_id and s.empresa_id=ae.empresa_id and s.perfil='dentista'`,
    ['Atendimento pendente\nO horário terminou. Abra a agenda para revisar e finalizar.']);
  return result.rowCount ?? 0;
}

export async function dispatchPendingAttendanceAlerts(): Promise<number> {
  const queued = await queuePendingAttendanceAlerts();
  await processPushQueue(undefined, 'dentista', 'pendencia');
  return queued;
}
