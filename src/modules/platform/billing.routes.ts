import { Router } from 'express';
import { z } from 'zod';
import { query, transaction } from '../../database/pool';
import { authenticate } from '../../middlewares/auth';
import { requirePermission } from '../../middlewares/permissions';
import { asyncHandler } from '../../utils/async-handler';
import { conflict, forbidden, notFound, badRequest } from '../../utils/http-error';
import { mercadoPagoOperator } from './mercado-pago';

export const platformBilling = Router();
export const clinicBilling = Router();
platformBilling.use(mercadoPagoOperator);
const id = z.string().uuid();
const date = z.string().date();
const plan = z.object({ nome:z.string().trim().min(2).max(100), valorCentavos:z.number().int().positive().max(100000000), ativo:z.boolean() });
const subscription = z.object({ planoId:id, ciclo:z.enum(['mensal','anual']), proximoVencimento:date, ativo:z.boolean() });
const invoice = z.object({
  vencimento:date,
  link:z.string().trim().max(1500).url().refine(value => {
    if (!value.startsWith('https://')) return false;
    const url = new URL(value);
    return !url.username && !url.password;
  }).nullable(),
});
const payment = z.object({ pagoEm:date, referencia:z.string().trim().min(3).max(180) });
const today = () => new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Sao_Paulo'}).format(new Date());

async function statement(empresaId: string, offset: number) {
  const [current, invoices] = await Promise.all([
    query(`select a.plano_id as "planoId",p.nome,p.valor_centavos as "valorCentavos", a.ciclo,a.ativo,
      a.proximo_vencimento::text as "proximoVencimento" from odonto.saas_assinaturas a
      join odonto.saas_planos p on p.id=a.plano_id where a.empresa_id=$1`,[empresaId]),
    query(`select id,competencia::text,vencimento::text,plano_nome as "planoNome",valor_centavos as "valorCentavos",
      link,pago_em::text as "pagoEm",case when pago_em is not null then 'paga'
      when vencimento<$3::date then 'vencida' else 'pendente' end as status
      from odonto.saas_cobrancas where empresa_id=$1 order by competencia desc limit 26 offset $2`,[empresaId,offset,today()]),
  ]);
  return { assinatura:current.rows[0] ?? null, cobrancas:invoices.rows.slice(0,25), temMais:invoices.rows.length>25 };
}
const offset = z.coerce.number().int().min(0).max(100000).default(0);

clinicBilling.get('/', authenticate, requirePermission('menu.configuracoes'), asyncHandler(async (req,res) => {
  const auth = req.auth!;
  if (auth.perfil !== 'gestor' && auth.perfil !== 'portal_admin') throw forbidden();
  res.set('Cache-Control','no-store').json(await statement(auth.empresaId,offset.parse(req.query.offset)));
}));

platformBilling.get('/planos', asyncHandler(async (_req,res) => {
  const { rows } = await query('select id,nome,valor_centavos as "valorCentavos",ativo from odonto.saas_planos order by nome');
  res.json(rows);
}));

platformBilling.put('/planos/:id', asyncHandler(async (req,res) => {
  const planId=req.params.id==='novo' ? null : id.parse(req.params.id);
  const p=plan.parse(req.body);
  try {
    await transaction(async client => {
      const {rows:[saved]}=planId
        ? await client.query('update odonto.saas_planos set nome=$1,valor_centavos=$2,ativo=$3 where id=$4 returning id',[p.nome,p.valorCentavos,p.ativo,planId])
        : await client.query('insert into odonto.saas_planos(nome,valor_centavos,ativo) values($1,$2,$3) returning id',[p.nome,p.valorCentavos,p.ativo]);
      if (!saved) throw notFound('Plano nao encontrado.');
      await client.query('insert into odonto.saas_auditoria(ator,acao,detalhes) values($1,$2,$3)',
        [res.locals.operator,'plano_salvo',{id:saved.id,...p}]);
    });
  } catch (error) {
    if ((error as {code?:string}).code==='23505') throw conflict('Ja existe um plano com este nome.');
    throw error;
  }
  res.json({success:true});
}));

platformBilling.get('/empresas/:id', asyncHandler(async (req,res) => {
  res.json(await statement(id.parse(req.params.id),offset.parse(req.query.offset)));
}));

platformBilling.put('/empresas/:id/assinatura', asyncHandler(async (req,res) => {
  const empresa=id.parse(req.params.id);
  const s=subscription.parse(req.body);
  await transaction(async client => {
    if (!(await client.query('select id from odonto.empresas where id=$1 for update',[empresa])).rowCount) throw notFound();
    if (!(await client.query(`select p.id from odonto.saas_planos p where p.id=$1 and (p.ativo or exists (
      select 1 from odonto.saas_assinaturas a where a.empresa_id=$2 and a.plano_id=p.id))`,[s.planoId,empresa])).rowCount) throw badRequest('Plano indisponivel.');
    await client.query(`insert into odonto.saas_assinaturas(empresa_id,plano_id,ciclo,proximo_vencimento,dia_vencimento,ativo)
      values($1,$2,$3,$4,extract(day from $4::date),$5)
      on conflict(empresa_id) do update set plano_id=excluded.plano_id,ciclo=excluded.ciclo,
      dia_vencimento=case when odonto.saas_assinaturas.proximo_vencimento=excluded.proximo_vencimento
        then odonto.saas_assinaturas.dia_vencimento else excluded.dia_vencimento end,
      proximo_vencimento=excluded.proximo_vencimento,ativo=excluded.ativo`,[empresa,s.planoId,s.ciclo,s.proximoVencimento,s.ativo]);
    await client.query("insert into odonto.plataforma_auditoria(empresa_id,ator,acao,detalhes) values($1,$2,'assinatura_salva',$3)",[empresa,res.locals.operator,s]);
  });
  res.json({success:true});
}));

platformBilling.post('/empresas/:id/cobrancas', asyncHandler(async (req,res) => {
  const empresa=id.parse(req.params.id);
  const input=invoice.parse(req.body);
  const result=await transaction(async client => {
    const {rows:[s]}=await client.query(`select a.ciclo,a.proximo_vencimento::text,p.nome,p.valor_centavos
      from odonto.saas_assinaturas a join odonto.saas_planos p on p.id=a.plano_id
      where a.empresa_id=$1 and a.ativo for update of a`,[empresa]);
    const {rows:[existing]}=await client.query(`select id from odonto.saas_cobrancas
      where empresa_id=$1 and competencia=date_trunc('month',$2::date)::date`,[empresa,input.vencimento]);
    if (existing) return { id:existing.id, repetida:true };
    if (!s || s.proximo_vencimento!==input.vencimento) throw conflict('Atualize a assinatura antes de emitir este vencimento.');
    const {rows:[saved]}=await client.query(`insert into odonto.saas_cobrancas(empresa_id,competencia,vencimento,plano_nome,valor_centavos,link)
      values($1,date_trunc('month',$2::date),$2,$3,$4,$5) returning id`,[empresa,input.vencimento,s.nome,s.valor_centavos,input.link]);
    await client.query(`with next_month as (select date_trunc('month',proximo_vencimento) +
      case when ciclo='anual' then interval '1 year' else interval '1 month' end as inicio
      from odonto.saas_assinaturas where empresa_id=$1)
      update odonto.saas_assinaturas set proximo_vencimento=n.inicio::date +
        least(dia_vencimento, extract(day from (n.inicio+interval '1 month - 1 day'))::int)-1
      from next_month n where empresa_id=$1`,[empresa]);
    await client.query("insert into odonto.plataforma_auditoria(empresa_id,ator,acao,detalhes) values($1,$2,'cobranca_emitida',$3)",
      [empresa,res.locals.operator,{id:saved.id,vencimento:input.vencimento,valorCentavos:s.valor_centavos}]);
    return {id:saved.id,repetida:false};
  });
  res.status(result.repetida ? 200 : 201).json(result);
}));

platformBilling.post('/cobrancas/:id/baixa', asyncHandler(async (req,res) => {
  const invoiceId=id.parse(req.params.id);
  const input=payment.parse(req.body);
  if(input.pagoEm>today()) throw badRequest('A data da baixa nao pode ser futura.');
  await transaction(async client => {
    const {rows:[row]}=await client.query('select empresa_id,pago_em::text,referencia from odonto.saas_cobrancas where id=$1 for update',[invoiceId]);
    if (!row) throw notFound();
    if (row.pago_em) {
      if (row.pago_em===input.pagoEm && row.referencia===input.referencia) return;
      throw conflict('Esta cobranca ja foi baixada.');
    }
    await client.query('update odonto.saas_cobrancas set pago_em=$2,referencia=$3 where id=$1',[invoiceId,input.pagoEm,input.referencia]);
    await client.query("insert into odonto.plataforma_auditoria(empresa_id,ator,acao,detalhes) values($1,$2,'cobranca_baixada',$3)",
      [row.empresa_id,res.locals.operator,{id:invoiceId,...input}]);
  });
  res.json({success:true});
}));
