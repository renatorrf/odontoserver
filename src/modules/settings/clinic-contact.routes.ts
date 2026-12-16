import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../database/pool';
import { asyncHandler } from '../../utils/async-handler';

export const clinicContactRoutes = Router();

const htmlEntities: Record<string,string> = { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' };
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character => htmlEntities[character]);

clinicContactRoutes.get('/:id', asyncHandler(async (req,res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const clinic = id.success ? (await query<{ nome:string; numero:string|null }>(`
    select e.nome_fantasia as nome, i.configuracao->>'clinicWhatsApp' as numero
    from odonto.empresas e join odonto.empresa_integracoes i on i.empresa_id=e.id
    where e.id=$1 and e.ativo and i.tipo='whatsapp_meta' and i.ativo`, [id.data])).rows[0] : null;
  const number = clinic?.numero ?? '';
  const available = Boolean(clinic && /^[1-9]\d{7,14}$/.test(number));
  const title = available && clinic ? escapeHtml(clinic.nome) : 'Contato indisponível';
  res.set({
    'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer', 'X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  }).status(available ? 200 : 404).type('html').send(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Contato Odonto</title>
<style>body{margin:auto;max-width:34rem;padding:2rem 1.25rem;font:1rem/1.5 system-ui;color:#182624;background:#f3f7f5}
h1{line-height:1.2;overflow-wrap:anywhere}a{display:inline-block;padding:.7rem 1rem;border-radius:8px;background:#126b62;color:white;font-weight:650}</style>
</head><body><main><small>Contato da clínica</small><h1>${title}</h1>
${available ? `<a href="https://wa.me/${number}" rel="noreferrer">Abrir WhatsApp da clínica</a>` :
  '<p>O canal de WhatsApp desta clínica não está disponível.</p>'}</main></body></html>`);
}));
