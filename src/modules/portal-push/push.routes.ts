import { Router } from 'express';
import { z } from 'zod';
import { query, transaction } from '../../database/pool';
import { asyncHandler } from '../../utils/async-handler';
import { badRequest, conflict } from '../../utils/http-error';
import { pushPublicKey, pushSubscriptionSchema } from './push.service';

const router = Router();
router.get('/chave', (_req, res) => { res.json({ chavePublica: pushPublicKey() }); });

router.put('/inscricao', asyncHandler(async (req, res) => {
  if (!pushPublicKey()) throw badRequest('Notificacoes push ainda nao configuradas.');
  const auth = req.auth!;
  const company = auth.perfil === 'paciente' ? null : auth.empresaId;
  const { endpoint, keys } = pushSubscriptionSchema.parse(req.body);
  await transaction(async (client) => {
    const current = await client.query(
      'select id,empresa_id,usuario_id,perfil from odonto.portal_push_inscricoes where endpoint=$1 for update', [endpoint],
    );
    const row = current.rows[0];
    if (row && (row.empresa_id !== company || row.usuario_id !== auth.usuarioId || row.perfil !== auth.perfil)) {
      throw conflict('O dispositivo ja tem uma inscricao de outro acesso. Desative-a neste dispositivo antes de cadastrar outra.');
    }
    const saved = await client.query(`insert into odonto.portal_push_inscricoes (empresa_id,usuario_id,perfil,endpoint,p256dh,segredo)
      values ($1,$2,$3,$4,$5,$6) on conflict (endpoint) do update set p256dh=excluded.p256dh,segredo=excluded.segredo
      where portal_push_inscricoes.empresa_id is not distinct from excluded.empresa_id
        and portal_push_inscricoes.usuario_id=excluded.usuario_id
        and portal_push_inscricoes.perfil=excluded.perfil`, [company,auth.usuarioId,auth.perfil,endpoint,keys.p256dh,keys.auth]);
    if (!saved.rowCount) throw conflict('Este dispositivo ja esta associado a outro acesso.');
  });
  res.status(204).end();
}));

router.delete('/inscricao', asyncHandler(async (req, res) => {
  const auth = req.auth!;
  const { endpoint } = z.object({ endpoint: z.string().max(2048) }).parse(req.body);
  await query('delete from odonto.portal_push_inscricoes where endpoint=$1 and empresa_id is not distinct from $2::uuid and usuario_id=$3 and perfil=$4',
    [endpoint,auth.perfil === 'paciente' ? null : auth.empresaId,auth.usuarioId,auth.perfil]);
  res.status(204).end();
}));

export default router;
