import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { transaction } from '../../database/pool';
import { asyncHandler } from '../../utils/async-handler';
import { HttpError, notFound, conflict, unauthorized } from '../../utils/http-error';

export const mercadoPagoOperator = Router();
export const mercadoPagoWebhook = Router();
const id = z.string().uuid();

function config() {
  const token = process.env.MP_SANDBOX_ACCESS_TOKEN?.trim();
  const secret = process.env.MP_SANDBOX_WEBHOOK_SECRET?.trim();
  if (!token?.startsWith('TEST-') || !secret) throw new HttpError(503, 'Homologacao Mercado Pago nao configurada.');
  return {token,secret};
}

export function validSignature(secret:string, paymentId:string, requestId:string, signature:string): boolean {
  const timestamp = /(?:^|,)\s*ts=(\d{1,16})(?:,|$)/.exec(signature)?.[1];
  const hash = /(?:^|,)\s*v1=([0-9a-f]{64})(?:,|$)/i.exec(signature)?.[1];
  if (!timestamp || !hash || !requestId || !/^\d{1,20}$/.test(paymentId)) return false;
  const expected = createHmac('sha256',secret).update(`id:${paymentId};request-id:${requestId};ts:${timestamp};`).digest();
  return timingSafeEqual(expected,Buffer.from(hash,'hex'));
}

async function request<T>(path:string, token:string, schema:z.ZodType<T>, body?:object): Promise<T> {
  try {
    const response = await fetch('https://api.mercadopago.com'+path,{
      method:body ? 'POST' : 'GET',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:body ? JSON.stringify(body) : undefined, signal:AbortSignal.timeout(8000), redirect:'error',
    });
    if (response.ok) return schema.parse(await response.json());
  } catch { /* Do not disclose provider responses or credentials. */ }
  throw new HttpError(502,'Nao foi possivel consultar o Mercado Pago. Tente novamente.');
}

const preference = z.object({
  id:z.string().min(1),
  sandbox_init_point:z.string().url().refine(value=>{
    const url = new URL(value);
    return url.protocol==='https:' && !url.username && !url.password && !url.port
      && /^(sandbox|www)\.mercadopago\.com(\.br)?$/.test(url.hostname);
  }),
});
const providerPayment = z.object({
  id:z.coerce.string(), external_reference:z.string().nullish(), status:z.string(),
  live_mode:z.boolean(), transaction_amount:z.number(), currency_id:z.string(), date_approved:z.string().nullish(),
});

mercadoPagoOperator.post('/cobrancas/:id/checkout-teste',asyncHandler(async (req,res)=>{
  const invoiceId=id.parse(req.params.id);
  const {token}=config();
  const result=await transaction(async client=>{
    const {rows:[invoice]}=await client.query('select valor_centavos,plano_nome,pago_em from odonto.saas_cobrancas where id=$1 for update',[invoiceId]);
    if (!invoice) throw notFound('Cobranca nao encontrada.');
    if (invoice.pago_em) throw conflict('Esta cobranca ja foi baixada.');
    const {rows:[existing]}=await client.query('select checkout_url as url, confirmado_em as "confirmadoEm" from odonto.saas_checkout_teste where cobranca_id=$1',[invoiceId]);
    if (existing) return existing;
    const checkout=await request('/checkout/preferences',token,preference,{
      external_reference:invoiceId,
      items:[{id:invoiceId,title:'Odonto - '+invoice.plano_nome,quantity:1,currency_id:'BRL',unit_price:invoice.valor_centavos/100}],
    });
    await client.query('insert into odonto.saas_checkout_teste(cobranca_id,preferencia_id,checkout_url,criado_por) values($1,$2,$3,$4)',
      [invoiceId,checkout.id,checkout.sandbox_init_point,res.locals.operator]);
    return {url:checkout.sandbox_init_point,confirmadoEm:null};
  });
  res.json(result);
}));

mercadoPagoWebhook.post('/',asyncHandler(async (req,res)=>{
  const {token,secret}=config();
  const paymentId=z.string().regex(/^\d{1,20}$/).parse(req.query['data.id']);
  if (!validSignature(secret,paymentId,req.get('x-request-id') ?? '',req.get('x-signature') ?? '')) throw unauthorized();
  const payment=await request('/v1/payments/'+paymentId,token,providerPayment);
  const invoice=id.safeParse(payment.external_reference);
  if (invoice.success && payment.id===paymentId && payment.live_mode===false && payment.status==='approved'
    && payment.currency_id==='BRL' && payment.date_approved && Number.isFinite(Date.parse(payment.date_approved))) {
    await transaction(async client=>{
      await client.query(`update odonto.saas_checkout_teste t set pagamento_id=$1, confirmado_em=$2
        from odonto.saas_cobrancas c where c.id=t.cobranca_id and c.id=$3
          and c.valor_centavos=$4 and t.confirmado_em is null`,
      [paymentId,payment.date_approved,invoice.data,Math.round(payment.transaction_amount*100)]);
    });
  }
  res.sendStatus(200);
}));
