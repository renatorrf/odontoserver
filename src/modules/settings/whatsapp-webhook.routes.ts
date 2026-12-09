import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { query, transaction } from '../../database/pool';
import { asyncHandler } from '../../utils/async-handler';
import { badRequest, forbidden, HttpError, unauthorized } from '../../utils/http-error';
import { requirePermission } from '../../middlewares/permissions';
import { getWhatsAppRuntimeConfig } from './integration.service';

export const whatsappWebhook = Router();
export const whatsappInbox = Router();
const digits = z.string().regex(/^\d{5,30}$/);
const contact = z.string().regex(/^\d{8,15}$/);
const wamid = z.string().min(1).max(300);
const timestamp = z.string().regex(/^\d{1,10}$/).transform(v=>new Date(Number(v)*1000).toISOString());
const message = z.object({id:wamid, from:contact, type:z.string().min(1).max(40), timestamp,
  text:z.object({body:z.string().max(4096)}).optional()});
const status = z.object({id:wamid,status:z.enum(['sent','delivered','read','failed']),timestamp});
const event = z.object({
  object:z.literal('whatsapp_business_account'),
  entry:z.array(z.object({ id:digits, changes:z.array(z.object({field:z.string(),value:z.unknown()})).max(100)})).max(100),
});
const eventValue = z.object({metadata:z.object({phone_number_id:digits}),
  messages:z.array(z.unknown()).max(500).optional(),statuses:z.array(z.unknown()).max(500).optional()});
const digest = (v:string)=>createHash('sha256').update(v).digest();

export function verifyWhatsAppSignature(body:Buffer, signature:string, secret:string):boolean {
  if (!secret || !/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
  return timingSafeEqual(createHmac('sha256',secret).update(body).digest(),Buffer.from(signature.slice(7),'hex'));
}

whatsappWebhook.get('/', (req,res) => {
  const token=process.env.WHATSAPP_VERIFY_TOKEN?.trim();
  const supplied=req.query['hub.verify_token'];
  const challenge=req.query['hub.challenge'];
  res.set('Cache-Control','no-store');
  if (!token || req.query['hub.mode']!=='subscribe' || typeof supplied!=='string'
    || typeof challenge!=='string' || !/^\d{1,50}$/.test(challenge)
    || !timingSafeEqual(digest(token),digest(supplied))) return res.sendStatus(403);
  return res.type('text/plain').send(challenge);
});

async function owners(client:PoolClient, phoneId:string) {
  const {rows}=await client.query<{empresa_id:string;waba:string}>(`
    select e.id as empresa_id, i.configuracao->>'businessAccountId' as waba
      from odonto.empresa_integracoes i join odonto.empresas e on e.id=i.empresa_id and e.ativo
     where i.tipo='whatsapp_meta' and i.ativo and i.configuracao->>'phoneNumberId'=$1 limit 2`,[phoneId]);
  return rows;
}

whatsappWebhook.post('/', express.raw({type:'application/json',limit:'256kb'}), asyncHandler(async (req,res)=>{
  if (!Buffer.isBuffer(req.body) || !verifyWhatsAppSignature(req.body,req.get('X-Hub-Signature-256') ?? '',
      process.env.WHATSAPP_APP_SECRET?.trim() ?? '')) throw unauthorized();
  let raw:unknown;
  try { raw=JSON.parse(req.body.toString('utf8')); } catch { throw badRequest('Evento invalido.'); }
  const input=event.safeParse(raw);
  if (!input.success) { res.sendStatus(200); return; }
  await transaction(async client=>{
    const routing=new Map<string, Awaited<ReturnType<typeof owners>>>();
    for (const entry of input.data.entry) for (const change of entry.changes) {
      if (change.field!=='messages') continue;
      const result=eventValue.safeParse(change.value);
      if (!result.success) continue;
      const value=result.data, phone=value.metadata.phone_number_id;
      if (!routing.has(phone)) routing.set(phone,await owners(client,phone));
      const matches=routing.get(phone)!;
      if (matches.length!==1 || (matches[0].waba && matches[0].waba!==entry.id)) continue;
      const company=matches[0].empresa_id;
      for (const item of value.messages ?? []) {
        const parsed=message.safeParse(item);
        if (!parsed.success) continue;
        const m=parsed.data;
        await client.query(`insert into odonto.whatsapp_mensagens
          (empresa_id,telefone_id,mensagem_id,contato,direcao,tipo,corpo,ocorrido_em)
          values ($1,$2,$3,$4,'recebida',$5,$6,least($7::timestamptz,now())) on conflict do nothing`,
        [company,phone,m.id,m.from,m.type,m.type==='text' ? m.text?.body ?? null : null,m.timestamp]);
      }
      for (const item of value.statuses ?? []) {
        const parsed=status.safeParse(item);
        if (!parsed.success) continue;
        const s=parsed.data;
        await client.query(`insert into odonto.whatsapp_entregas values($1,$2,$3,$4,$5)
          on conflict (empresa_id,telefone_id,mensagem_id,status) do nothing`,[company,phone,s.id,s.status,s.timestamp]);
      }
    }
  });
  res.sendStatus(200);
}));

whatsappInbox.use(requirePermission('configuracoes.integracoes.editar'), (req,res,next)=>{
  res.set('Cache-Control','no-store');
  if (req.auth?.perfil!=='gestor' && req.auth?.perfil!=='portal_admin') return next(forbidden());
  next();
});
async function inboxConfig(company:string) {
  const {rows}=await query<{empresa_id:string}>(`
    select other.empresa_id from odonto.empresa_integracoes own
    join odonto.empresa_integracoes other on other.tipo=own.tipo and other.ativo
      and other.configuracao->>'phoneNumberId'=own.configuracao->>'phoneNumberId'
    where own.empresa_id=$1 and own.tipo='whatsapp_meta' and own.ativo limit 2`,[company]);
  const config=await getWhatsAppRuntimeConfig(company);
  if (rows.length!==1 || rows[0].empresa_id!==company || !config.active || !digits.safeParse(config.phoneNumberId).success) {
    throw new HttpError(409,'Configure um numero WhatsApp ativo e exclusivo desta clinica em Integracoes.');
  }
  return config;
}
whatsappInbox.get('/conversas',asyncHandler(async (req,res)=>{
  const company=req.auth!.empresaId,config=await inboxConfig(company);
  const {rows}=await query(`select contato,max(ocorrido_em) as "ultimaMensagem" from odonto.whatsapp_mensagens
    where empresa_id=$1 and telefone_id=$2 group by contato order by max(ocorrido_em) desc,contato limit 100`,[company,config.phoneNumberId]);
  res.json({conversas:rows});
}));
whatsappInbox.get('/conversas/:contato',asyncHandler(async (req,res)=>{
  const company=req.auth!.empresaId,config=await inboxConfig(company);
  const {rows}=await query(`select m.mensagem_id as id,m.direcao,m.tipo,m.corpo,m.ocorrido_em as "ocorridoEm",s.status
    from odonto.whatsapp_mensagens m left join lateral (
      select s.status from odonto.whatsapp_entregas s
      where s.empresa_id=m.empresa_id and s.telefone_id=m.telefone_id and s.mensagem_id=m.mensagem_id
      order by case s.status when 'read' then 4 when 'delivered' then 3 when 'failed' then 2 else 1 end desc limit 1
    ) s on true where m.empresa_id=$1 and m.telefone_id=$2 and m.contato=$3 order by m.ocorrido_em desc,m.mensagem_id desc limit 100`,
    [company,config.phoneNumberId,contact.parse(req.params.contato)]);
  res.json({mensagens:rows.reverse()});
}));
whatsappInbox.post('/conversas/:contato',asyncHandler(async (req,res)=>{
  const auth=req.auth!,config=await inboxConfig(auth.empresaId);
  const to=contact.parse(req.params.contato);
  const {texto}=z.object({texto:z.string().trim().min(1).max(4096)}).parse(req.body);
  const open=await query(`select 1 from odonto.whatsapp_mensagens where empresa_id=$1 and telefone_id=$2
    and contato=$3 and direcao='recebida' and ocorrido_em > now()-interval '24 hours' limit 1`,[auth.empresaId,config.phoneNumberId,to]);
  if (!open.rowCount) throw new HttpError(409,'Janela de atendimento encerrada. Use um modelo aprovado pelo WhatsApp.');
  if (!config.accessToken || !/^v\d+\.\d+$/.test(config.apiVersion)) throw badRequest('Configuracao WhatsApp invalida.');
  let providerId:string;
  try {
    const response=await fetch(`https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/messages`,{
      method:'POST',headers:{Authorization:'Bearer '+config.accessToken,'Content-Type':'application/json'},
      body:JSON.stringify({messaging_product:'whatsapp',to,type:'text',text:{body:texto,preview_url:false}}),
      signal:AbortSignal.timeout(10000),redirect:'error',
    });
    if (!response.ok) throw new Error();
    providerId=z.object({messages:z.array(z.object({id:wamid})).min(1)}).parse(await response.json()).messages[0].id;
  } catch { throw new HttpError(502,'O WhatsApp nao confirmou o envio. Confira a conversa antes de tentar novamente.'); }
  await query(`insert into odonto.whatsapp_mensagens(empresa_id,telefone_id,mensagem_id,contato,direcao,tipo,corpo,ocorrido_em,usuario_id)
    values($1,$2,$3,$4,'enviada','text',$5,now(),$6) on conflict do nothing`,[auth.empresaId,config.phoneNumberId,providerId,to,texto,auth.usuarioId]);
  res.status(201).json({id:providerId});
}));
