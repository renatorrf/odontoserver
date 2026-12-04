import { PoolClient } from 'pg';
import { AuthContext } from '../../types/public';
import { conflict } from '../../utils/http-error';

export const completedQuoteAppointmentSql = (company: string, quote: string) =>
  `exists (select 1 from odonto.agenda_eventos ae where ae.empresa_id=${company}
    and ae.orcamento_id=${quote} and ae.status in ('atendido','concluido'))`;

export async function hasCompletedQuoteAppointment(client: PoolClient, auth: AuthContext, quoteId: string) {
  const { rows: [row] } = await client.query<{ locked: boolean }>(
    `select ${completedQuoteAppointmentSql('$1', '$2')} as locked`, [auth.empresaId, quoteId],
  );
  return row.locked;
}

export async function assertQuoteEditable(client: PoolClient, auth: AuthContext, quoteId: string) {
  if (await hasCompletedQuoteAppointment(client, auth, quoteId)) {
    throw conflict('O orcamento esta vinculado a um atendimento concluido.');
  }
  await assertNoQuoteReceipts(client, auth, quoteId);
}

export async function hasActiveQuoteReceipts(client: PoolClient, auth: AuthContext, quoteId: string) {
  const active = await client.query(`select 1 from odonto.paciente_financeiro_lancamentos f
    join odonto.paciente_financeiro_pagamentos p on p.lancamento_id=f.id and p.empresa_id=f.empresa_id
    where f.empresa_id=$1 and f.orcamento_id=$2 and p.estornado_em is null and p.valor>0 limit 1`,
  [auth.empresaId, quoteId]);
  return Boolean(active.rowCount);
}

// Callers changing a linked consultation hold its row lock; quote writes hold the quote row lock.
export async function assertNoQuoteReceipts(client: PoolClient, auth: AuthContext, quoteId: string | null) {
  if (quoteId && await hasActiveQuoteReceipts(client, auth, quoteId)) {
    throw conflict('Este atendimento tem recebimento registrado e nao pode ser editado, remarcado ou cancelado.');
  }
}

export async function assertUnpaidAppointment(client: PoolClient, auth: AuthContext, eventId: string) {
  const { rows: [event] } = await client.query<{ orcamento_id: string | null }>(
    'select orcamento_id from odonto.agenda_eventos where empresa_id=$1 and id=$2', [auth.empresaId, eventId],
  );
  await assertNoQuoteReceipts(client, auth, event?.orcamento_id ?? null);
}

export async function syncUnpaidQuoteTitle(client: PoolClient, auth: AuthContext, quoteId: string, dueDate: string, origin: string) {
  const { rows: [quote] } = await client.query<{ paciente_id: string | null; total: string }>(
    `select o.paciente_id, greatest(0, coalesce(sum(case when not i.cortesia
         then i.valor_total - i.desconto_valor else 0 end),0) - o.desconto_valor)::text as total
       from odonto.orcamentos o left join odonto.orcamento_itens i
         on i.empresa_id=o.empresa_id and i.orcamento_id=o.id
      where o.id=$1 and o.empresa_id=$2 group by o.id`, [quoteId, auth.empresaId],
  );
  if (!quote?.paciente_id) return;
  const { rows: titles } = await client.query<{ id: string; valor: string; locked: boolean }>(
    `select f.id, f.valor::text, (f.boleto_operacao_id is not null or f.total_parcelas > 1 or exists (
       select 1 from odonto.paciente_financeiro_pagamentos pg
        where pg.lancamento_id=f.id and pg.empresa_id=f.empresa_id and pg.estornado_em is null
     )) as locked from odonto.paciente_financeiro_lancamentos f
     where f.empresa_id=$1 and f.orcamento_id=$2 and f.status<>'cancelado' for update of f`, [auth.empresaId, quoteId],
  );
  if (titles.some((title) => title.locked) || titles.length > 1) return;
  const title = titles[0];
  if (title) {
    if (Number(quote.total) === 0) await client.query(
      `update odonto.paciente_financeiro_lancamentos set status='cancelado',cancelado_em=now(),updated_by=$3
        where id=$1 and empresa_id=$2`, [title.id, auth.empresaId, auth.usuarioId],
    );
    else if (title.valor !== quote.total) await client.query(
      'update odonto.paciente_financeiro_lancamentos set valor=$3,updated_by=$4 where id=$1 and empresa_id=$2',
      [title.id, auth.empresaId, quote.total, auth.usuarioId],
    );
    return;
  }
  if (Number(quote.total) <= 0) return;
  const { rows: [created] } = await client.query<{ id: string }>(
    `insert into odonto.paciente_financeiro_lancamentos
       (empresa_id,paciente_id,orcamento_id,descricao,vencimento,valor,created_by,updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,$7) returning id`,
    [auth.empresaId, quote.paciente_id, quoteId, `Orcamento #${quoteId.slice(0, 8).toUpperCase()}`, dueDate, quote.total, auth.usuarioId],
  );
  await client.query(`insert into odonto.audit_logs (empresa_id,usuario_id,entidade,entidade_id,acao,payload)
    values ($1,$2,'paciente_financeiro_lancamento',$3,'titulo_criado',$4::jsonb)`,
  [auth.empresaId, auth.usuarioId, created.id, JSON.stringify({ pacienteId: quote.paciente_id, orcamentoId: quoteId, origem: origin })]);
}

export async function assertQuoteCompositionEditable(client: PoolClient, auth: AuthContext, quoteId: string) {
  const locked = await client.query(
    `select 1 from odonto.paciente_financeiro_lancamentos f
       where f.empresa_id=$1 and f.orcamento_id=$2 and f.status<>'cancelado'
         and (f.total_parcelas > 1 or f.boleto_operacao_id is not null or exists (
           select 1 from odonto.paciente_financeiro_pagamentos pg
            where pg.empresa_id=f.empresa_id and pg.lancamento_id=f.id and pg.estornado_em is null
         )) limit 1`, [auth.empresaId, quoteId],
  );
  if (locked.rowCount) throw conflict('O orcamento tem recebimentos ou parcelas emitidas internamente. A composicao nao pode ser alterada.');
}

export async function readQuoteComposition(client: PoolClient, auth: AuthContext, quoteId: string) {
  return (await client.query(
    `select i.id, i.catalogo_procedimento_id, i.descricao, i.quantidade, i.valor_total, i.duracao_minutos,
            i.cortesia, i.cortesia_justificativa, i.desconto_valor
       from odonto.orcamento_itens i where i.empresa_id=$1 and i.orcamento_id=$2 order by i.id`, [auth.empresaId, quoteId],
  )).rows;
}
