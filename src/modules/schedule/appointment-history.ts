import { query } from '../../database/pool';
import { AuthContext } from '../../types/public';

export async function noteAppointment(db: { query: typeof query }, auth: AuthContext, id: string, message: string, newStatus?: string) {
  await db.query(`insert into odonto.agenda_evento_status_historico
    (empresa_id,agenda_evento_id,status_anterior,status_novo,justificativa,created_by)
    select empresa_id,id,status::text,coalesce($4,status::text),$3,$5 from odonto.agenda_eventos
      where empresa_id=$1 and id=$2`, [auth.empresaId, id, message, newStatus ?? null, auth.usuarioId]);
}

export const pendingProposalSql = `
  select jsonb_build_object('id',pr.id,'inicioEm',pr.inicio_em,'fimEm',pr.fim_em) as proposta
    from odonto.agenda_propostas_horario pr
   where pr.empresa_id=ae.empresa_id and pr.agenda_evento_id=ae.id and pr.versao_horario=ae.versao_horario
     and pr.status='pendente' and pr.inicio_em>now() and ae.status in ('agendado','confirmado','atrasado')
   limit 1
`;
