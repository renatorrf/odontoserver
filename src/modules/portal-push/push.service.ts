import { PoolClient } from 'pg';
import { z } from 'zod';
import { query } from '../../database/pool';
import { isPushEndpoint, readVapidConfig, VapidDetails } from './push-config';

type PushProfile = 'dentista' | 'paciente';
type Subscription = { endpoint: string; keys: { p256dh: string; auth: string } };
const webPush: {
  sendNotification(subscription: Subscription, payload: string, options: {
    vapidDetails: VapidDetails; TTL: number; timeout: number; topic: string;
  }): Promise<unknown>;
} = require('web-push');

const key = (length: number) => z.string().regex(/^[a-zA-Z0-9_-]+$/)
  .max(100).refine((value) => Buffer.from(value, 'base64url').length === length);
export const pushSubscriptionSchema = z.object({
  endpoint: z.string().max(2048).refine(isPushEndpoint, 'Provedor de notificacao nao suportado.'),
  keys: z.object({ p256dh: key(65), auth: key(16) }),
});

export function pushPublicKey() {
  return readVapidConfig(process.env)?.publicKey ?? null;
}

export async function queueAppointmentPush(
  client: PoolClient,
  eventId: string,
  profile: PushProfile,
  message: string,
  expires?: string,
  title?: string,
) {
  // Keep compatibility with queued messages that predate custom titles.
  const queuedMessage = title ? `${title}\n${message}`.slice(0, 160) : message;
  await client.query(`
    insert into odonto.portal_push_fila (inscricao_id,evento_id,versao_horario,mensagem,expira_em)
    select s.id,e.id,e.versao_horario,$3,least(coalesce($4::timestamptz,'infinity'),now()+interval '12 hours')
      from odonto.agenda_eventos e
      join odonto.pacientes p on p.id=e.paciente_id and p.empresa_id=e.empresa_id
      join odonto.profissionais pr on pr.id=e.profissional_id and pr.empresa_id=e.empresa_id
      join odonto.portal_push_inscricoes s on s.perfil=$2 and (s.empresa_id=e.empresa_id or s.perfil='paciente')
       and s.usuario_id=case when $2='paciente' then p.usuario_id else pr.usuario_id end
     where e.id=$1 and coalesce($4::timestamptz,'infinity')>now()
  `, [eventId, profile, queuedMessage, expires ?? null]);
}

interface Delivery {
  id: string;
  evento_id: string;
  inscricao_id: string;
  endpoint: string;
  p256dh: string;
  segredo: string;
  perfil: PushProfile;
  empresa_id: string;
  clinica: string;
  mensagem: string;
  tentativas: number;
  ttl: number;
}

export async function processPushQueue(eventId?: string, profile?: PushProfile) {
  const vapidDetails = readVapidConfig(process.env);
  if (!vapidDetails) return;
  if (!eventId) await query(`delete from odonto.portal_push_fila where expira_em <= now() or tentativas >= 5`);
  const deliveries = await query<Delivery>(`
    with jobs as (
      select f.id from odonto.portal_push_fila f
       join odonto.portal_push_inscricoes sub on sub.id=f.inscricao_id
       where f.tentar_em<=now() and f.expira_em>now() and f.tentativas<5
         and ($1::uuid is null or f.evento_id=$1)
         and ($2::text is null or sub.perfil=$2)
       order by f.tentar_em,f.id limit 12 for update of f skip locked
    ), claimed as (
      update odonto.portal_push_fila f set tentar_em=now()+interval '2 minutes', tentativas=f.tentativas+1
        from jobs where f.id=jobs.id returning f.*
    )
    select f.id,f.evento_id,f.inscricao_id,s.endpoint,s.p256dh,s.segredo,s.perfil,e.empresa_id,c.nome_fantasia as clinica,f.mensagem,f.tentativas,
           greatest(floor(extract(epoch from f.expira_em-now())),0)::int as ttl
      from claimed f join odonto.portal_push_inscricoes s on s.id=f.inscricao_id
      join odonto.agenda_eventos e on e.id=f.evento_id and (e.empresa_id=s.empresa_id or s.perfil='paciente')
      join odonto.empresas c on c.id=e.empresa_id and c.ativo
      join odonto.pacientes p on p.id=e.paciente_id and p.empresa_id=e.empresa_id
      join odonto.profissionais pr on pr.id=e.profissional_id and pr.empresa_id=e.empresa_id
      join odonto.usuarios u on u.id=s.usuario_id and u.ativo
     where f.versao_horario=e.versao_horario and e.status not in ('cancelado','faltou','atendido','concluido')
       and ((s.perfil='paciente' and p.usuario_id=s.usuario_id and p.status='ativo')
         or (s.perfil='dentista' and pr.usuario_id=s.usuario_id and pr.status='ativo'))
       and exists (select 1 from odonto.usuario_empresas ue
           where ue.empresa_id=e.empresa_id and ue.usuario_id=s.usuario_id
             and ue.perfil::text=s.perfil and ue.ativo)
  `, [eventId ?? null, profile ?? null]);
  await Promise.all(deliveries.rows.map(async (delivery) => {
    if (!isPushEndpoint(delivery.endpoint)) {
      await query('delete from odonto.portal_push_inscricoes where id=$1', [delivery.inscricao_id]);
      return;
    }
    const patient = delivery.perfil === 'paciente';
    const url = patient
      ? '/cliente?' + new URLSearchParams({ empresaId:delivery.empresa_id, agendamentoId:delivery.evento_id })
      : '/profissional';
    const separator = delivery.mensagem.indexOf('\n');
    const title = patient ? delivery.clinica : separator < 0 ? 'Agenda Odonto' : delivery.mensagem.slice(0, separator);
    const body = patient ? 'Você tem uma atualização na sua agenda. Abra o portal para consultar.'
      : separator < 0 ? delivery.mensagem : delivery.mensagem.slice(separator + 1);
    try {
      await webPush.sendNotification(
        { endpoint: delivery.endpoint, keys: { auth: delivery.segredo, p256dh: delivery.p256dh } },
        JSON.stringify({ notification: {
          title, body, icon: '/icons/icon-192x192.png', tag: `odonto-${delivery.evento_id}`,
          data: { onActionClick: { default: { operation: 'navigateLastFocusedOrOpen', url } } },
        } }),
        { vapidDetails, TTL: delivery.ttl, timeout: 5_000, topic: delivery.evento_id.replace(/-/g, '') },
      );
      await query('delete from odonto.portal_push_fila where id=$1', [delivery.id]);
    } catch (error: unknown) {
      const code = (error as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) {
        await query('delete from odonto.portal_push_inscricoes where id=$1', [delivery.inscricao_id]);
      } else {
        await query(`update odonto.portal_push_fila set tentar_em=now()+tentativas*interval '3 minutes' where id=$1`, [delivery.id]);
      }
    }
  }));
}
