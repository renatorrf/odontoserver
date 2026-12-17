import { billableQuoteSql } from './billable-quote';
import { query, transaction } from '../../database/pool';
import { defaultReceiptBank } from './bank-routing';
import { AuthContext } from '../../types/public';
import { badRequest, conflict, forbidden, notFound } from '../../utils/http-error';
import { hasAccessPermission } from '../access/access-control.service';
import { createApprovalRequest } from '../access/approval-request.service';
import { ApprovalExecutionContext, isRetroactiveDate } from '../access/financial-approval';
import { PaymentReversalInput, QuoteReceiptInput, ReceivablesQuery } from './receivables.schemas';
import { calculateFinancialPosition } from './receivables.calculator';
import { completeAppointmentFromReceipt } from '../schedule/schedule.service';
import { ScheduleStatus } from '../schedule/schedule-status';

interface ReceivableRow {
  orcamento_id: string;
  numero: string;
  paciente_id: string;
  paciente_nome: string;
  whatsapp: string | null;
  origem: string;
  criado_em: string;
  vencimento: string;
  valor: string;
  valor_pago: string;
  saldo: string;
  proxima_parcela_id: string | null;
  proxima_parcela_banco_id: string | null;
  proxima_parcela_saldo: string | null;
  ultimo_recebimento: string | null;
  formas_pagamento: string[] | null;
  parcelas_cartao: number | null;
  status: string;
}

export async function listQuoteReceipts(auth: AuthContext, quoteId: string) {
  const result = await query<{
    id: string; valor: string; forma: string; data: string; banco: string | null; referencia: string | null;
    parcela: number; totalParcelas: number; estornadoEm: string | null; motivoEstorno: string | null; responsavel: string | null;
  }>(`
    select p.id,p.valor::text,p.forma_pagamento::text as forma,p.pago_em as data,
           b.nome as banco,p.referencia,f.numero_parcela as parcela,f.total_parcelas as "totalParcelas",
           p.estornado_em as "estornadoEm",p.justificativa_estorno as "motivoEstorno",u.nome as responsavel
      from odonto.paciente_financeiro_lancamentos f
      join odonto.paciente_financeiro_pagamentos p on p.empresa_id=f.empresa_id and p.lancamento_id=f.id
      left join odonto.bancos b on b.empresa_id=p.empresa_id and b.id=p.banco_id
      left join odonto.usuarios u on u.id=p.created_by
     where f.empresa_id=$1 and f.orcamento_id=$2
     order by p.pago_em desc,p.id desc limit 101`, [auth.empresaId,quoteId]);
  return { lancamentos: result.rows.slice(0,100).map(row => ({...row, valor:Number(row.valor)})),
    temMais: result.rows.length > 100 };
}

const baseSql = `
  with quote_values as (
    select o.id, o.empresa_id, o.paciente_id, o.nome_contato, o.whatsapp, o.origem::text,
           o.created_at, coalesce(o.validade, o.created_at::date) as vencimento,
           greatest(
             coalesce(sum(oi.valor_total), 0)
             - coalesce(sum(oi.valor_total) filter (where oi.cortesia), 0)
             - coalesce(sum(oi.desconto_valor) filter (where not oi.cortesia), 0)
             - o.desconto_valor,
             0
           ) as valor
      from odonto.orcamentos o
      left join odonto.orcamento_itens oi on oi.orcamento_id = o.id
     where o.empresa_id = $1 and o.paciente_id is not null
       and ${billableQuoteSql}
     group by o.id
  ), payments as (
    select fl.orcamento_id, sum(pg.valor) filter (where pg.estornado_em is null) as valor_pago,
           sum(pg.valor + pg.desconto - pg.acrescimo) filter (where pg.estornado_em is null) as liquidado,
           max(pg.pago_em) filter (where pg.estornado_em is null) as ultimo_recebimento,
           array_agg(distinct pg.forma_pagamento::text) filter (where pg.estornado_em is null) as formas_pagamento,
           max(pg.parcelas_cartao) filter (where pg.estornado_em is null) as parcelas_cartao
      from odonto.paciente_financeiro_lancamentos fl
      left join odonto.paciente_financeiro_pagamentos pg on pg.lancamento_id = fl.id and pg.empresa_id = fl.empresa_id
     where fl.empresa_id = $1 and fl.orcamento_id is not null and fl.status <> 'cancelado'
     group by fl.orcamento_id
  )
  select q.id as orcamento_id, upper(substr(q.id::text, 1, 8)) as numero, q.paciente_id,
         p.nome as paciente_nome, coalesce(pc.celular, q.whatsapp) as whatsapp, q.origem,
         q.created_at::text as criado_em, coalesce(boleto.vencimento,q.vencimento)::text as vencimento,
         (q.valor + coalesce(boleto.juros,0))::text as valor,
         greatest(q.valor + coalesce(boleto.juros,0) - coalesce(pay.liquidado,0),0)::text as saldo,
         next_boleto.id as proxima_parcela_id, next_boleto.boleto_banco_id as proxima_parcela_banco_id,
         next_boleto.saldo::text as proxima_parcela_saldo,
         coalesce(pay.valor_pago, 0)::text as valor_pago, pay.ultimo_recebimento::text,
         pay.formas_pagamento, pay.parcelas_cartao,
         case when coalesce(pay.liquidado, 0) >= q.valor + coalesce(boleto.juros,0) then 'pago'
              when coalesce(boleto.vencimento,q.vencimento) < current_date then 'vencido'
              when coalesce(pay.liquidado, 0) > 0 then 'parcialmente_pago' else 'pendente' end as status
    from quote_values q
    join odonto.pacientes p on p.id = q.paciente_id and p.empresa_id = q.empresa_id
    left join odonto.paciente_contatos pc on pc.paciente_id = p.id
    left join payments pay on pay.orcamento_id = q.id
    left join lateral (
      select sum(f.boleto_juros) as juros, min(f.vencimento) filter (where f.status<>'pago') as vencimento
        from odonto.paciente_financeiro_lancamentos f where f.empresa_id=q.empresa_id and f.orcamento_id=q.id
          and f.boleto_operacao_id is not null and f.status<>'cancelado'
    ) boleto on true
    left join lateral (
      select f.id, f.boleto_banco_id, greatest(f.valor-coalesce(sum(pg.valor+pg.desconto-pg.acrescimo),0),0) as saldo
        from odonto.paciente_financeiro_lancamentos f
        left join odonto.paciente_financeiro_pagamentos pg
          on pg.empresa_id=f.empresa_id and pg.lancamento_id=f.id and pg.estornado_em is null
       where f.empresa_id=q.empresa_id and f.orcamento_id=q.id and f.boleto_operacao_id is not null
         and f.status not in ('cancelado','pago')
       group by f.id order by f.vencimento,f.numero_parcela limit 1
    ) next_boleto on true`;

function map(row: ReceivableRow) {
  const valor = Number(row.valor);
  const pago = Number(row.valor_pago);
  return { orcamentoId: row.orcamento_id, numero: row.numero, pacienteId: row.paciente_id,
    pacienteNome: row.paciente_nome, whatsapp: row.whatsapp, origem: row.origem,
    criadoEm: row.criado_em, vencimento: row.vencimento, valor, valorPago: pago,
    saldo: Number(row.saldo), ultimoRecebimento: row.ultimo_recebimento,
    proximaParcelaId: row.proxima_parcela_id,
    proximaParcelaBancoId: row.proxima_parcela_banco_id,
    proximaParcelaSaldo: row.proxima_parcela_saldo == null ? null : Number(row.proxima_parcela_saldo),
    formasPagamento: row.formas_pagamento ?? [], parcelasCartao: row.parcelas_cartao, status: row.status };
}

async function logRejectedFinancialOperation(auth: AuthContext, action: string, entityId: string, payload: Record<string, unknown>) {
  try {
    await query(`insert into odonto.audit_logs (empresa_id, usuario_id, entidade, entidade_id, acao, payload)
      values ($1, $2, 'financeiro', $3, $4, $5::jsonb)`, [auth.empresaId, auth.usuarioId, entityId, action,
      JSON.stringify({ perfil: auth.perfil, ...payload })]);
  } catch {
    // An audit failure must not replace the original business error.
  }
}

export async function listReceivables(auth: AuthContext, input: ReceivablesQuery) {
  const result = await query<{items:ReceivableRow[];quantidade:string;total:string;recebido:string;saldo:string;vencido:string}>(`with source as (
    ${baseSql}
    where q.created_at::date between $2 and $3
      and ($5 = '' or odonto.search_text(p.nome) like '%' || odonto.search_text($5) || '%'
        or (regexp_replace($5, '\\D', '', 'g') <> '' and regexp_replace(coalesce(pc.celular, q.whatsapp, ''), '\\D', '', 'g') like '%' || regexp_replace($5, '\\D', '', 'g') || '%'))

  ), filtered as (select * from source where $4='todos' or status=$4)
  select count(*)::text as quantidade,coalesce(sum(valor::numeric),0)::text as total,
    coalesce(sum(valor_pago::numeric),0)::text as recebido,
    coalesce(sum(saldo::numeric),0)::text as saldo,
    coalesce(sum(saldo::numeric) filter (where status='vencido'),0)::text as vencido,
    (select coalesce(json_agg(page),'[]'::json) from
      (select * from filtered order by vencimento,paciente_nome,orcamento_id limit $6 offset $7) page) as items
    from filtered`,[auth.empresaId,input.inicio,input.fim,input.status,input.search,input.limite,(input.pagina-1)*input.limite]);
  const row=result.rows[0];
  return {items:row.items.map(map),pagina:input.pagina,temMais:input.pagina*input.limite<Number(row.quantidade),
    resumo:{quantidade:Number(row.quantidade),total:Number(row.total),recebido:Number(row.recebido),saldo:Number(row.saldo),vencido:Number(row.vencido)}};
}

export async function receiveQuote(
  auth: AuthContext,
  quoteId: string,
  input: QuoteReceiptInput,
  approval?: ApprovalExecutionContext,
) {
  if (isRetroactiveDate(input.recebidoEm) && !approval) {
    if (!(await hasAccessPermission(auth, 'financeiro.recebimentos.retroativo.solicitar'))) {
      throw forbidden('Seu perfil nao pode solicitar recebimentos retroativos.');
    }
    const request = await createApprovalRequest(
      auth,
      'recebimento_retroativo',
      'orcamento',
      quoteId,
      { quoteId, input },
      input.justificativaRetroativa ?? '',
    );
    return { pendenteAprovacao: true as const, solicitacaoId: request.id, status: request.status };
  }
  try {
    return await transaction(async (client) => {
    const existingOperation = await client.query<{ id: string; valor: string }>(
      `select id, valor::text from odonto.paciente_financeiro_pagamentos
        where empresa_id = $1 and idempotency_key = $2`, [auth.empresaId, input.idempotencyKey]);
    if (existingOperation.rowCount) {
      return { id: existingOperation.rows[0].id, valor: Number(existingOperation.rows[0].valor), idempotente: true };
    }

    // Match the agenda write order: appointment, then quote, then ledger.
    const linked = await client.query<{ id: string; status: ScheduleStatus }>(`
      select id, status::text from odonto.agenda_eventos
       where empresa_id=$1 and orcamento_id=$2 and tipo='consulta' and status<>'cancelado'
       for update`, [auth.empresaId, quoteId]);
    const event = linked.rows[0];
    const quote = await client.query<{ paciente_id: string | null; nome_contato: string; desconto_valor: string }>(`
      select paciente_id, nome_contato, desconto_valor::text
        from odonto.orcamentos
       where id = $1 and empresa_id = $2 and status not in ('cancelado', 'expirado', 'nao_aprovado', 'recusado')
       for update`, [quoteId, auth.empresaId]);
    if (!quote.rowCount) throw notFound('Orcamento nao encontrado.');
    if (input.agendamentoId && input.agendamentoId !== event?.id) {
      throw conflict('O agendamento informado nao esta vinculado a este orcamento ou foi cancelado.');
    }
    if (!event && (await client.query(`select 1 from odonto.agenda_eventos
      where empresa_id=$1 and orcamento_id=$2 and tipo='consulta' and status<>'cancelado'`,
    [auth.empresaId, quoteId])).rowCount) {
      throw conflict('O agendamento mudou. Atualize os dados antes de receber.');
    }
    const current = quote.rows[0];
    if (!current.paciente_id) throw badRequest('Vincule o orcamento a um paciente antes de receber.');
    const values = await client.query<{ bruto: string; cortesias: string; descontos_itens: string }>(`
      select coalesce(sum(valor_total), 0)::text as bruto,
             coalesce(sum(valor_total) filter (where cortesia), 0)::text as cortesias,
             coalesce(sum(desconto_valor) filter (where not cortesia), 0)::text as descontos_itens
        from odonto.orcamento_itens where orcamento_id = $1`, [quoteId]);
    let total = Math.max(0, Number(values.rows[0].bruto) - Number(values.rows[0].cortesias)
      - Number(values.rows[0].descontos_itens) - Number(current.desconto_valor));
    if (total <= 0) throw badRequest('O orcamento nao possui valor para recebimento.');
    await client.query(`select pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [auth.empresaId, quoteId]);
    const operationAfterLock = await client.query<{ id: string; valor: string }>(
      `select id, valor::text from odonto.paciente_financeiro_pagamentos
        where empresa_id = $1 and idempotency_key = $2`, [auth.empresaId, input.idempotencyKey]);
    if (operationAfterLock.rowCount) {
      return { id: operationAfterLock.rows[0].id, valor: Number(operationAfterLock.rows[0].valor), idempotente: true };
    }
    let titleCreated = false;
    const titles = await client.query<{ id: string; valor: string; status: string; boleto: boolean; banco_id: string | null }>(
      `select id,valor::text,status::text,(boleto_operacao_id is not null or total_parcelas > 1) as boleto,
          boleto_banco_id as banco_id from odonto.paciente_financeiro_lancamentos
        where empresa_id=$1 and orcamento_id=$2 and status<>'cancelado'
        order by vencimento,numero_parcela,created_at for update`, [auth.empresaId, quoteId]);
    const hasInstallments = titles.rows.some((title) => title.boleto);
    const selected = hasInstallments ? titles.rows.find((title) => title.status !== 'pago') : titles.rows[0];
    if (hasInstallments && !selected) throw conflict('Todas as parcelas deste orcamento ja foram pagas.');
    if (input.tituloId && input.tituloId !== selected?.id) throw conflict('O titulo pendente mudou. Atualize o saldo antes de receber.');
    if (hasInstallments && selected) total = Number(selected.valor);
    let entryId = selected?.id;
    if (!entryId) {
      const entry = await client.query<{ id: string }>(`insert into odonto.paciente_financeiro_lancamentos
        (empresa_id, paciente_id, orcamento_id, descricao, vencimento, valor, created_by, updated_by)
        values ($1, $2, $3, $4, current_date, $5, $6, $6) returning id`,
        [auth.empresaId, current.paciente_id, quoteId, `Orcamento #${quoteId.slice(0, 8).toUpperCase()} - ${current.nome_contato}`, total, auth.usuarioId]);
      titleCreated = true;
      entryId = entry.rows[0].id;
    }
    if (titleCreated) {
      await client.query(`insert into odonto.audit_logs (empresa_id, usuario_id, entidade, entidade_id, acao, payload)
        values ($1, $2, 'paciente_financeiro_lancamento', $3, 'titulo_criado', $4::jsonb)`, [auth.empresaId,
        auth.usuarioId, entryId, JSON.stringify({ perfil: auth.perfil, pacienteId: current.paciente_id,
          orcamentoId: quoteId, agendamentoId: input.agendamentoId ?? null, origem: input.origem, valor: total })]);
    }
    const paid = await client.query<{ recebido: string; desconto: string; acrescimo: string }>(`select coalesce(sum(valor), 0)::text as recebido,
      coalesce(sum(desconto), 0)::text as desconto, coalesce(sum(acrescimo), 0)::text as acrescimo
      from odonto.paciente_financeiro_pagamentos where empresa_id = $1 and lancamento_id = $2 and estornado_em is null`,
      [auth.empresaId, entryId]);
    const received = Number(paid.rows[0].recebido);
    const balance = calculateFinancialPosition({ valor: total, recebido: received, desconto: Number(paid.rows[0].desconto), acrescimo: Number(paid.rows[0].acrescimo) }).saldo;
    if (input.desconto > balance) throw badRequest('O desconto excede o saldo do titulo.');
    if (input.valor + input.desconto > balance + input.acrescimo + 0.005) throw badRequest(`O valor excede o saldo de ${balance.toFixed(2)}.`);
    const bankId = input.bancoId ?? (input.formaPagamento === 'boleto' ? selected?.banco_id : null)
      ?? await defaultReceiptBank(client, auth.empresaId, input.formaPagamento);
    if (bankId) {
      const bank = await client.query('select 1 from odonto.bancos where id = $1 and empresa_id = $2 and ativo', [bankId, auth.empresaId]);
      if (!bank.rowCount) throw badRequest('Conta bancaria invalida ou inativa.');
    }
    const payment = await client.query<{ id: string }>(`insert into odonto.paciente_financeiro_pagamentos
      (empresa_id, lancamento_id, valor, forma_pagamento, parcelas_cartao, pago_em, referencia, banco_id, observacoes,
       desconto, acrescimo, idempotency_key, created_by)
      values ($1, $2, $3, $4::odonto.paciente_forma_pagamento, $5, coalesce($6::timestamptz, now()), $7, $8, $9, $10, $11, $12, $13) returning id`,
      [auth.empresaId, entryId, input.valor, input.formaPagamento, input.parcelasCartao ?? null,
        input.recebidoEm ?? null, input.referencia ?? null, bankId, input.observacoes ?? null,
        input.desconto, input.acrescimo, input.idempotencyKey, auth.usuarioId]);
    const newPaid = received + input.valor;
    const position = calculateFinancialPosition({ valor: total, recebido: newPaid, desconto: Number(paid.rows[0].desconto) + input.desconto, acrescimo: Number(paid.rows[0].acrescimo) + input.acrescimo });
    const newBalance = position.saldo;
    const status = position.status;
    await client.query(`update odonto.paciente_financeiro_lancamentos set status = $3::odonto.paciente_financeiro_status,
      valor = $5, updated_by = $4 where id = $1 and empresa_id = $2`, [entryId, auth.empresaId, status, auth.usuarioId, total]);
    await client.query(`update odonto.orcamentos set status = case when status in ('rascunho','enviado','aguardando_aprovacao') then 'aprovado' else status end,
      updated_by = $3, updated_at = now() where id = $1 and empresa_id = $2`, [quoteId, auth.empresaId, auth.usuarioId]);
    await client.query(`insert into odonto.audit_logs (empresa_id, usuario_id, entidade, entidade_id, acao, payload)
      values ($1, $2, 'paciente_financeiro_lancamento', $3, $4, $5::jsonb)`, [auth.empresaId, auth.usuarioId,
      entryId, status === 'pago' ? 'recebimento_integral' : 'recebimento_parcial', JSON.stringify({
        perfil: auth.perfil, pacienteId: current.paciente_id, orcamentoId: quoteId, agendamentoId: event?.id ?? null,
        recebimentoId: payment.rows[0].id, origem: input.origem, valor: input.valor, desconto: input.desconto,
        acrescimo: input.acrescimo, saldoAnterior: balance, saldoNovo: newBalance, formaPagamento: input.formaPagamento,
        solicitacaoAprovacaoId: approval?.approvalId ?? null, aprovadoPor: approval?.approvedBy ?? null,
      })]);
    const atendimentoConcluido = event
      ? await completeAppointmentFromReceipt(client, auth, event.id, event.status, payment.rows[0].id, input.recebidoEm)
      : false;
    return { id: payment.rows[0].id, tituloId: entryId, valor: input.valor, valorPago: newPaid, saldo: newBalance, status, atendimentoConcluido, idempotente: false };
    });
  } catch (error: unknown) {
    await logRejectedFinancialOperation(auth, 'tentativa_recebimento_invalida', quoteId, {
      orcamentoId: quoteId, agendamentoId: input.agendamentoId ?? null, origem: input.origem,
      motivo: error instanceof Error ? error.message : 'Erro nao identificado',
    });
    throw error;
  }
}

export async function reversePayment(
  auth: AuthContext,
  paymentId: string,
  input: PaymentReversalInput,
  approval?: ApprovalExecutionContext,
) {
  const paymentDate = await query<{ pago_em: string }>(`
    select pago_em::text from odonto.paciente_financeiro_pagamentos
     where id = $1 and empresa_id = $2 and estornado_em is null`, [paymentId, auth.empresaId]);
  if (!paymentDate.rowCount) throw notFound('Recebimento nao encontrado.');
  if (isRetroactiveDate(paymentDate.rows[0].pago_em) && !approval) {
    const request = await createApprovalRequest(
      auth,
      'estorno_recebimento_retroativo',
      'paciente_financeiro_pagamento',
      paymentId,
      { paymentId, input },
      input.justificativa,
    );
    return { pendenteAprovacao: true as const, solicitacaoId: request.id, status: request.status };
  }
  try {
    return await transaction(async (client) => {
    const payment = await client.query<{ id: string; lancamento_id: string; estornado_em: string | null; valor: string }>(`
      select id, lancamento_id, estornado_em::text, valor::text from odonto.paciente_financeiro_pagamentos
       where id = $1 and empresa_id = $2 for update`, [paymentId, auth.empresaId]);
    if (!payment.rowCount) throw notFound('Recebimento nao encontrado.');
    if (payment.rows[0].estornado_em) throw badRequest('Este recebimento ja foi estornado.');
    const title = await client.query<{ id: string; paciente_id: string; orcamento_id: string | null; valor: string }>(`
      select id, paciente_id, orcamento_id, valor::text from odonto.paciente_financeiro_lancamentos
       where id = $1 and empresa_id = $2 for update`, [payment.rows[0].lancamento_id, auth.empresaId]);
    if (!title.rowCount) throw notFound('Titulo nao encontrado.');
    await client.query(`update odonto.paciente_financeiro_pagamentos set estornado_em = now(), estornado_por = $3,
      justificativa_estorno = $4, referencia_estorno = $5, tipo_estorno = $6::text,
      status_estorno_provedor = case when $6::text = 'interno' then 'nao_solicitado' when $6::text = 'solicitado_provedor' then 'solicitado' else 'confirmado' end
      where id = $1 and empresa_id = $2`, [paymentId, auth.empresaId, auth.usuarioId, input.justificativa, input.referencia ?? null, input.tipo]);
    const totals = await client.query<{ recebido: string; desconto: string; acrescimo: string }>(`
      select coalesce(sum(valor),0)::text as recebido, coalesce(sum(desconto),0)::text as desconto,
             coalesce(sum(acrescimo),0)::text as acrescimo from odonto.paciente_financeiro_pagamentos
       where empresa_id = $1 and lancamento_id = $2 and estornado_em is null`, [auth.empresaId, title.rows[0].id]);
    const position = calculateFinancialPosition({ valor: Number(title.rows[0].valor), recebido: Number(totals.rows[0].recebido),
      desconto: Number(totals.rows[0].desconto), acrescimo: Number(totals.rows[0].acrescimo) });
    const { saldo, status } = position;
    await client.query(`update odonto.paciente_financeiro_lancamentos set status = $3::odonto.paciente_financeiro_status,
      updated_by = $4 where id = $1 and empresa_id = $2`, [title.rows[0].id, auth.empresaId, status, auth.usuarioId]);
    await client.query(`insert into odonto.audit_logs (empresa_id, usuario_id, entidade, entidade_id, acao, payload)
      values ($1, $2, 'paciente_financeiro_pagamento', $3, 'estorno', $4::jsonb)`, [auth.empresaId, auth.usuarioId,
      paymentId, JSON.stringify({ perfil: auth.perfil, pacienteId: title.rows[0].paciente_id, orcamentoId: title.rows[0].orcamento_id,
        tituloId: title.rows[0].id, recebimentoId: paymentId, origem: input.origem, tipo: input.tipo,
        justificativa: input.justificativa, valor: Number(payment.rows[0].valor), saldoNovo: saldo,
        solicitacaoAprovacaoId: approval?.approvalId ?? null, aprovadoPor: approval?.approvedBy ?? null })]);
    return { id: paymentId, tituloId: title.rows[0].id, status, saldo, tipo: input.tipo };
    });
  } catch (error: unknown) {
    await logRejectedFinancialOperation(auth, 'tentativa_estorno_invalida', paymentId, {
      recebimentoId: paymentId, origem: input.origem,
      motivo: error instanceof Error ? error.message : 'Erro nao identificado',
    });
    throw error;
  }
}
