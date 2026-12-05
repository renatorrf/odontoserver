import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { query, transaction } from '../../database/pool';
import { authenticate } from '../../middlewares/auth';
import { requirePermission } from '../../middlewares/permissions';
import { asyncHandler } from '../../utils/async-handler';
import { conflict, forbidden, notFound, unauthorized } from '../../utils/http-error';
import { platformBilling } from './billing.routes';
import { env } from '../../config/env';

export const platformRoutes = Router();
export const brandingRoutes = Router();
const digest = (value: string) => createHash('sha256').update(value).digest();
const slug = z.string().min(3).max(60).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const company = z.object({ nome: z.string().trim().min(2).max(160), slug, ativo: z.boolean() });
const params = z.object({ id: z.string().uuid() });

platformRoutes.post('/convites/aceitar', asyncHandler(async (req, res) => {
  const input = z.object({
    token: z.string().regex(/^[a-f0-9]{64}$/),
    nome: z.string().trim().min(2).max(160),
    login: z.string().trim().min(3).max(100),
    senha: z.string().min(12).refine(value => Buffer.byteLength(value) <= 72),
  }).parse(req.body);
  const hash = digest(input.token).toString('hex');
  const lookup = await query('select 1 from odonto.plataforma_convites where token_hash=$1 and utilizado_em is null and expira_em>now()', [hash]);
  if (!lookup.rowCount) throw notFound('Convite invalido ou expirado.');
  const password = await bcrypt.hash(input.senha, 12);
  try {
    await transaction(async (client) => {
      const active = await client.query(`select e.id from odonto.empresas e
        join odonto.plataforma_convites c on c.empresa_id=e.id
        where c.token_hash=$1 and e.ativo for update of e`, [hash]);
      if (!active.rowCount) throw notFound('Convite invalido ou expirado.');
      const invite = (await client.query<{empresa_id: string}>(`
        update odonto.plataforma_convites c set utilizado_em=now()
         where token_hash=$1 and utilizado_em is null and expira_em>now()
           and exists(select 1 from odonto.empresas e where e.id=c.empresa_id and e.ativo)
         returning empresa_id`, [hash])).rows[0];
      if (!invite) throw notFound('Convite invalido ou expirado.');
      const user = (await client.query<{id: string}>(`
        insert into odonto.usuarios(nome,login,senha_hash) values($1,$2,$3) returning id`,
      [input.nome, input.login, password])).rows[0];
      await client.query("insert into odonto.usuario_empresas(usuario_id,empresa_id,perfil,master) values($1,$2,'gestor',true)", [user.id, invite.empresa_id]);
      await client.query("insert into odonto.plataforma_auditoria(empresa_id,ator,acao) values($1,$2,'convite_aceito')", [invite.empresa_id, user.id]);
    });
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw conflict('Este login ja existe. Escolha outro.');
    throw error;
  }
  res.status(201).json({ success: true });
}));

platformRoutes.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const key = process.env.PLATFORM_ADMIN_KEY?.trim();
  const operator = process.env.PLATFORM_ADMIN_ACTOR?.trim();
  const supplied = req.get('Authorization')?.match(/^Bearer (.+)$/)?.[1] ?? '';
  if (!operator || !key || key.length < 32 || !timingSafeEqual(digest(supplied), digest(key))) return next(unauthorized());
  res.locals.operator = operator;
  next();
});

platformRoutes.use('/faturamento', platformBilling);

platformRoutes.get('/empresas', asyncHandler(async (req, res) => {
  const search = z.string().trim().max(120).default('').parse(req.query.busca);
  const offset = z.coerce.number().int().min(0).max(100000).default(0).parse(req.query.offset);
  const { rows } = await query(`
    select id,nome_fantasia as nome,slug,ativo from odonto.empresas
     where strpos(lower(nome_fantasia),lower($1))>0 or strpos(coalesce(slug,''),lower($1))>0
     order by nome_fantasia,id limit 51 offset $2`, [search, offset]);
  res.json({ empresas: rows.slice(0, 50), temMais: rows.length > 50 });
}));

platformRoutes.put('/empresas/:id', asyncHandler(async (req, res) => {
  const id = req.params.id === 'nova' ? null : params.parse(req.params).id;
  const input = company.parse(req.body);
  try {
    const result = await transaction(async (client) => {
      const previous = id ? (await client.query('select nome_fantasia as nome,slug,ativo from odonto.empresas where id=$1 for update', [id])).rows[0] : null;
      if (id && !previous) throw notFound();
      const { rows: [saved] } = id
        ? await client.query('update odonto.empresas set nome_fantasia=$1,slug=$2,ativo=$3 where id=$4 returning id', [input.nome,input.slug,input.ativo,id])
        : await client.query('insert into odonto.empresas(nome_fantasia,slug,ativo) values($1,$2,$3) returning id', [input.nome,input.slug,input.ativo]);
      if (previous?.ativo && !input.ativo) {
        await client.query('update odonto.login_sessions set ativo=false where empresa_id=$1 and ativo', [saved.id]);
        await client.query('delete from odonto.plataforma_convites where empresa_id=$1 and utilizado_em is null', [saved.id]);
      }
      const action = !previous ? 'criada' : previous.ativo === input.ativo ? 'editada' : input.ativo ? 'reativada' : 'suspensa';
      await client.query('insert into odonto.plataforma_auditoria(empresa_id,ator,acao,detalhes) values($1,$2,$3,$4)',
        [saved.id, res.locals.operator, action, { anterior: previous, atual: input }]);
      return { id: saved.id, ...input };
    });
    res.json(result);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw conflict('Identificador de clinica ja utilizado.');
    throw error;
  }
}));

platformRoutes.post('/empresas/:id/convite', asyncHandler(async (req, res) => {
  const { id } = params.parse(req.params);
  const token = randomBytes(32).toString('hex');
  await transaction(async (client) => {
    if (!(await client.query('select 1 from odonto.empresas where id=$1 and ativo for update',[id])).rowCount) throw notFound();
    if ((await client.query("select 1 from odonto.usuario_empresas where empresa_id=$1 and perfil='gestor' and ativo limit 1",[id])).rowCount) {
      throw conflict('A clinica ja possui um gestor ativo.');
    }
    await client.query('delete from odonto.plataforma_convites where empresa_id=$1 and utilizado_em is null',[id]);
    await client.query("insert into odonto.plataforma_convites(token_hash,empresa_id,expira_em) values($1,$2,now()+interval '24 hours')", [digest(token).toString('hex'),id]);
    await client.query("insert into odonto.plataforma_auditoria(empresa_id,ator,acao) values($1,$2,'convite_criado')", [id,res.locals.operator]);
  });
  res.status(201).json({ token });
}));

const png = z.string().max(300000).refine(value => {
  if (!value.startsWith('data:image/png;base64,')) return false;
  const encoded = value.slice(22);
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.toString('base64') === encoded && bytes.length >= 33
    && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    && bytes.subarray(12, 16).toString() === 'IHDR'
    && [bytes.readUInt32BE(16), bytes.readUInt32BE(20)].every(size => size > 0 && size <= 2048);
}, 'Envie uma imagem PNG de ate 220 KB e 2048 pixels por lado.');
const color = z.string().regex(/^#[0-9a-f]{6}$/i).refine(value => {
  const channels = [1, 3, 5].map(i => parseInt(value.slice(i, i+2),16)/255)
    .map(c => c <= .04045 ? c/12.92 : ((c+.055)/1.055)**2.4);
  return 1.05 / (.05 + .2126*channels[0] + .7152*channels[1] + .0722*channels[2]) >= 4.5;
}, 'Escolha uma cor mais escura para manter o contraste com branco.');
const sizeOf = (value: string) => {
  const bytes = Buffer.from(value.slice(22), 'base64');
  return bytes.length >= 24 ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] : [];
};
const identity = z.object({ nome: z.string().trim().min(2).max(100), principal: color, destaque: color,
  logo: png.nullable(), icone: png.nullable(),
  icone192: png.refine(value=>sizeOf(value).every(size=>size===192)).nullable().optional(),
});
const brandSelect = `select e.id as "empresaId",e.slug,e.nome_fantasia as clinica,i.identidade
  from odonto.empresas e left join odonto.identidade_clinica i on i.empresa_id=e.id`;

const portal = z.enum(['paciente','profissional','gestor']);
const portals = {
  paciente:{ login:'/cliente/login',scope:'/cliente',label:'Paciente' },
  profissional:{ login:'/profissional/login',scope:'/profissional',label:'Profissional' },
  gestor:{ login:'/home',scope:'/',label:'Gestor' },
};
const publicBrand = async (value: unknown) => (await query(brandSelect+' where e.slug=$1 and e.ativo',[slug.parse(value)])).rows[0];
brandingRoutes.get('/clinicas/:slug/:portal.webmanifest', asyncHandler(async (req,res)=>{
  const site=z.string().url().parse(req.query.site);
  if (!env.corsOrigin.includes(site) || new URL(site).origin!==site || (req.get('Origin') && req.get('Origin')!==site)) throw forbidden();
  const brand=await publicBrand(req.params.slug);
  if (!brand) throw notFound('Clinica nao encontrada.');
  const kind=portal.parse(req.params.portal);
  const {login,scope,label}=portals[kind];
  const name=brand.identidade?.nome ?? brand.clinica;
  const icon=(size:number,key:'icone'|'icone192')=>{
    const value=brand.identidade?.[key];
    const branded=typeof value==='string' && sizeOf(value).every(n=>n===size) && sizeOf(value).length===2;
    return {src:branded ? `./icone/${size}.png` : `${site}/icons/icon-${size}x${size}.png`,
      sizes:`${size}x${size}`,type:'image/png',purpose:'any'};
  };
  res.set('Cache-Control','no-store').type('application/manifest+json').send(JSON.stringify({
    id:`${site}/?odonto-clinica=${brand.empresaId}&portal=${kind}`,
    start_url:`${site}${login}?clinica=${brand.slug}`, scope:site+scope,
    name:`${name} | ${label}`, short_name:name.slice(0,24), lang:'pt-BR',display:'standalone',
    background_color:'#f7f9f8', theme_color:brand.identidade?.principal ?? '#126b62',
    icons:[icon(192,'icone192'),icon(512,'icone')],
  }));
}));
brandingRoutes.get('/clinicas/:slug/icone/:size.png', asyncHandler(async (req,res)=>{
  const size=z.enum(['192','512']).parse(req.params.size);
  const brand=await publicBrand(req.params.slug);
  const asset=brand?.identidade?.[size==='192' ? 'icone192' : 'icone'];
  if (typeof asset!=='string' || !png.safeParse(asset).success || !sizeOf(asset).every(n=>n===Number(size))) throw notFound();
  res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}).type('image/png').send(Buffer.from(asset.slice(22),'base64'));
}));
brandingRoutes.get('/clinicas/:slug', asyncHandler(async (req,res) => {
  const result = await query(brandSelect + ' where e.slug=$1 and e.ativo',[slug.parse(req.params.slug)]);
  if (!result.rowCount) throw notFound('Clinica nao encontrada.');
  res.set('Cache-Control','no-store').json(result.rows[0]);
}));
brandingRoutes.get('/identidade', authenticate, asyncHandler(async (req,res) => {
  const {rows} = await query(brandSelect + ' where e.id=$1',[req.auth!.empresaId]);
  res.set('Cache-Control','no-store').json(rows[0]);
}));
brandingRoutes.put('/identidade', authenticate, requirePermission('configuracoes.integracoes.editar'), asyncHandler(async (req,res) => {
  const auth = req.auth!;
  if (!['gestor','portal_admin'].includes(auth.perfil)) throw forbidden();
  const input = identity.nullable().parse(req.body);
  await transaction(async client => {
    if (input) await client.query(`insert into odonto.identidade_clinica(empresa_id,identidade) values($1,$2)
      on conflict(empresa_id) do update set identidade=excluded.identidade,updated_at=now()`, [auth.empresaId,input]);
    else await client.query('delete from odonto.identidade_clinica where empresa_id=$1',[auth.empresaId]);
    await client.query('insert into odonto.plataforma_auditoria(empresa_id,ator,acao) values($1,$2,$3)',
      [auth.empresaId,auth.usuarioId,input ? 'marca_publicada' : 'marca_restaurada']);
  });
  res.json({ success:true });
}));
