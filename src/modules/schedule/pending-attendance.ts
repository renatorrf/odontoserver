import { query } from '../../database/pool';
import { AuthContext } from '../../types/public';
import { ScheduleStatus } from './schedule-status';

export const pendingAttendanceSql = `ae.tipo='consulta' and not ae.ausencia_profissional and ae.fim_em<=now()
  and ae.status in ('agendado','confirmado','atrasado','em_espera','em_atendimento')`;

export async function listPendingAttendance(auth: AuthContext, includeItems: boolean) {
  if (!includeItems) {
    const { rows:[row] } = await query<{ total: number }>(`select count(*)::int as total
      from odonto.agenda_eventos ae where ae.empresa_id=$1 and ${pendingAttendanceSql}`, [auth.empresaId]);
    return { total:row.total, atendimentos:[] };
  }
  const { rows } = await query<{
    id:string; inicioEm:Date; status:ScheduleStatus; pacienteNome:string|null; profissionalNome:string|null; total:number;
  }>(`select ae.id,ae.inicio_em as "inicioEm",ae.status::text,
      p.nome as "pacienteNome",pr.nome as "profissionalNome",count(*) over()::int as total
    from odonto.agenda_eventos ae
    left join odonto.pacientes p on p.id=ae.paciente_id and p.empresa_id=ae.empresa_id
    left join odonto.profissionais pr on pr.id=ae.profissional_id and pr.empresa_id=ae.empresa_id
    where ae.empresa_id=$1 and ${pendingAttendanceSql}
    order by (ae.status='em_atendimento') desc,ae.inicio_em,ae.id limit 100`, [auth.empresaId]);
  return { total:rows[0]?.total ?? 0, atendimentos:rows.map(({ total, ...event }) => event) };
}
