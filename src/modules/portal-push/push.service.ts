import { PoolClient } from 'pg';
import { z } from 'zod';
import { query } from '../../database/pool';

type PushProfile = 'dentista' | 'paciente';
type Subscription = { endpoint: string; keys: { p256dh: string; auth: string } };
type VapidDetails = { publicKey: string; privateKey: string; subject: string };
const webPush: {
  sendNotification(subscription: Subscription, payload: string, options: {
    vapidDetails: VapidDetails; TTL: number; timeout: number; topic: string;
  }): Promise<unknown>;
} = require('web-push');

export function isPushEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    const hosts = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'];
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash
      && url.pathname.length > 1 && (hosts.includes(url.hostname) || url.hostname.endsWith('.notify.windows.com'));
  } catch {
    return false;
  }
}

const key = (length: number) => z.string().regex(/^[a-zA-Z0-9_-]+$/)
  .max(100).refine((value) => Buffer.from(value, 'base64url').length === length);
export const pushSubscriptionSchema = z.object({
  endpoint: z.string().max(2048).refine(isPushEndpoint, 'Provedor de notificacao nao suportado.'),
  keys: z.object({ p256dh: key(65), auth: key(16) }),
});

function vapid(): VapidDetails | null {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim();
  return publicKey && privateKey && subject ? { publicKey, privateKey, subject } : null;
}

export function pushPublicKey() {
  return vapid()?.publicKey ?? null;
}

export async function queueAppointmentPush(
  client: PoolClient,
  eventId: string,
  profile: PushProfile,
  message: string,
  expires?: string,
) {
  await client.query(`
    insert into odonto.portal_push_fila (inscricao_id,evento_id,versao_horario,mensagem,expira_em)
    select s.id,e.id,e.versao_horario,$3,least(coalesce($4::timestamptz,'infinity'),now()+interval '12 hours')
      from odonto.agenda_eventos e
      join odonto.pacientes p on p.id=e.paciente_id and p.empresa_id=e.empresa_id
      join odonto.profissionais pr on pr.id=e.profissional_id and pr.empresa_id=e.empresa_id
      join odonto.portal_push_inscricoes s on s.empresa_id=e.empresa_id and s.perfil=$2
       and s.usuario_id=case when $2='paciente' then p.usuario_id else pr.usuario_id end
     where e.id=$1 and coalesce($4::timestamptz,'infinity')>now()
  `, [eventId, profile, message, expires ?? null]);
}

interface Delivery {
  id: string;
  inscricao_id: string;
  endpoint: string;
  p256dh: string;
  segredo: string;
  perfil: PushProfile;
  mensagem: string;
  tentativas: number;
  ttl: number;
}

export async function processPushQueue() {
  const vapidDetails = vapid();
  if (!vapidDetails) return;
  await query(`delete from odonto.portal_push_fila where expira_em <= now() or tentativas >= 5`);
  const deliveries = await query<Delivery>(`
    with jobs as (
      select f.id from odonto.portal_push_fila f
       where f.tentar_em<=now() and f.expira_em>now()
       order by f.tentar_em,f.id limit 12 for update skip locked
    ), claimed as (
      update odonto.portal_push_fila f set tentar_em=now()+interval '2 minutes', tentativas=f.tentativas+1
        from jobs where f.id=jobs.id returning f.*
    )
    select f.id,f.inscricao_id,s.endpoint,s.p256dh,s.segredo,s.perfil,f.mensagem,f.tentativas,
           greatest(floor(extract(epoch from f.expira_em-now())),0)::int as ttl
      from claimed f join odonto.portal_push_inscricoes s on s.id=f.inscricao_id
      join odonto.agenda_eventos e on e.id=f.evento_id and e.empresa_id=s.empresa_id
      join odonto.pacientes p on p.id=e.paciente_id and p.empresa_id=e.empresa_id
      join odonto.profissionais pr on pr.id=e.profissional_id and pr.empresa_id=e.empresa_id
      join odonto.usuarios u on u.id=s.usuario_id and u.ativo
     where f.versao_horario=e.versao_horario and e.status not in ('cancelado','faltou','atendido','concluido')
       and ((s.perfil='paciente' and p.usuario_id=s.usuario_id and p.status='ativo')
         or (s.perfil='dentista' and pr.usuario_id=s.usuario_id and pr.status='ativo'))
       and exists (select 1 from odonto.usuario_empresas ue
           where ue.empresa_id=s.empresa_id and ue.usuario_id=s.usuario_id
             and ue.perfil::text=s.perfil and ue.ativo)
  `);
  await Promise.all(deliveries.rows.map(async (delivery) => {
    if (!isPushEndpoint(delivery.endpoint)) {
      await query('delete from odonto.portal_push_inscricoes where id=$1', [delivery.inscricao_id]);
      return;
    }
    const url = delivery.perfil === 'paciente' ? '/cliente' : '/profissional';
    try {
      await webPush.sendNotification(
        { endpoint: delivery.endpoint, keys: { auth: delivery.segredo, p256dh: delivery.p256dh } },
        JSON.stringify({ notification: {
          title: 'Odonto', body: delivery.mensagem, icon: '/icons/icon-192x192.png', tag: 'odonto-agenda',
          data: { onActionClick: { default: { operation: 'navigateLastFocusedOrOpen', url } } },
        } }),
        { vapidDetails, TTL: delivery.ttl, timeout: 5_000, topic: 'odonto-agenda' },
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
