import { query, transaction } from '../../database/pool';
import { AuthContext } from '../../types/public';
import { conflict, notFound } from '../../utils/http-error';

export async function getProfessionalPortalLink(auth: AuthContext, professionalId: string) {
  const result = await query<{ usuario_id: string | null }>(
    'select usuario_id from odonto.profissionais where id=$1 and empresa_id=$2', [professionalId, auth.empresaId],
  );
  if (!result.rowCount) throw notFound('Profissional nao encontrado.');
  const candidates = await query<{ id: string; nome: string; login: string }>(`
    select u.id,u.nome,u.login::text from odonto.usuario_empresas ue join odonto.usuarios u on u.id=ue.usuario_id
     where ue.empresa_id=$1 and ue.perfil='dentista' and ue.ativo and u.ativo
       and not exists(select 1 from odonto.profissionais p where p.empresa_id=ue.empresa_id
         and p.usuario_id=u.id and p.status='ativo' and p.id<>$2)
     order by u.nome`, [auth.empresaId, professionalId]);
  return { usuarioId: result.rows[0].usuario_id, usuarios: candidates.rows };
}

export async function setProfessionalPortalLink(auth: AuthContext, professionalId: string, userId: string | null) {
  await transaction(async (client) => {
    const locked = await client.query('select usuario_id from odonto.profissionais where id=$1 and empresa_id=$2 for update', [professionalId, auth.empresaId]);
    if (!locked.rowCount) throw notFound('Profissional nao encontrado.');
    if (userId) {
      await client.query('select pg_advisory_xact_lock(hashtext($1),hashtext($2))', [auth.empresaId,userId]);
      const candidate = await client.query(`select 1 from odonto.usuario_empresas ue join odonto.usuarios u on u.id=ue.usuario_id
         where ue.empresa_id=$1 and ue.usuario_id=$2 and ue.perfil='dentista' and ue.ativo and u.ativo
           and not exists(select 1 from odonto.profissionais p where p.empresa_id=$1 and p.usuario_id=$2 and p.status='ativo' and p.id<>$3)`,
        [auth.empresaId,userId,professionalId]);
      if (!candidate.rowCount) throw conflict('Escolha um usuario Dentista ativo e ainda nao vinculado nesta clinica.');
    }
    if (locked.rows[0].usuario_id === userId) return;
    await client.query('update odonto.profissionais set usuario_id=$3,updated_by=$4 where id=$1 and empresa_id=$2', [professionalId,auth.empresaId,userId,auth.usuarioId]);
    await client.query(`insert into odonto.audit_logs (empresa_id,usuario_id,entidade,entidade_id,acao,payload)
      values ($1,$2,'profissionais',$3,'acesso_portal_profissional',$4::jsonb)`,
    [auth.empresaId,auth.usuarioId,professionalId,JSON.stringify({ anterior: locked.rows[0].usuario_id, usuarioId: userId })]);
  });
}
