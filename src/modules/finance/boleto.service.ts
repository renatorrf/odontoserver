import { z } from 'zod';
import { defaultReceiptBank } from './bank-routing';
import { query, transaction } from '../../database/pool';
import { AuthContext } from '../../types/public';
import { badRequest, conflict, notFound } from '../../utils/http-error';
import { splitBoleto } from './receivables.calculator';
import { assertQuoteCompositionEditable, syncUnpaidQuoteTitle } from './quote-titles';

export const boletoDate = z.string().date();
const percentage = z.number().min(0).max(100);
export const boletoSettingsSchema = z.object({
  ativo: z.boolean().default(false),
  layout: z.enum(['240', '400']).default('240'),
  bancoId: z.string().uuid().nullable().default(null),
  convenio: z.string().trim().max(40).default(''),
  carteira: z.string().trim().max(20).default(''),
  jurosMoraMensal: percentage.default(0),
  multaPercentual: percentage.default(0),
  acrescimoFixo: z.number().min(0).max(999999).default(0),
}).refine((value) => !value.ativo || (value.bancoId && value.convenio && value.carteira),
  { message: 'Informe banco, convenio e carteira para habilitar a configuracao.' });

export const boletoPlanSchema = z.object({
  parcelas: z.number().int().min(1).max(48),
  primeiroVencimento: boletoDate,
  jurosPercentual: percentage.default(0),
  bancoId: z.string().uuid().nullable().optional(),
  idempotencyKey: z.string().uuid(),
});

export async function getBoletoSettings(auth: AuthContext) {
  const { rows: [row] } = await query<{ configuracao: z.infer<typeof boletoSettingsSchema> }>(
    'select configuracao from odonto.empresa_boleto_cnab where empresa_id=$1', [auth.empresaId],
  );
  return row?.configuracao ?? boletoSettingsSchema.parse({});
}

export async function saveBoletoSettings(auth: AuthContext, input: z.infer<typeof boletoSettingsSchema>) {
  await transaction(async (client) => {
    if (input.bancoId && !(await client.query('select 1 from odonto.bancos where empresa_id=$1 and id=$2 and ativo',
      [auth.empresaId, input.bancoId])).rowCount) throw badRequest('Conta bancaria invalida ou inativa.');
    await client.query(`insert into odonto.empresa_boleto_cnab (empresa_id,configuracao,updated_by)
      values ($1,$2::jsonb,$3) on conflict (empresa_id) do update
      set configuracao=excluded.configuracao,updated_by=excluded.updated_by,updated_at=now()`,
    [auth.empresaId, JSON.stringify(input), auth.usuarioId]);
    await client.query(`insert into odonto.audit_logs (empresa_id,usuario_id,entidade,entidade_id,acao)
      values ($1,$2,'empresa_boleto_cnab',$1,'configuracao_atualizada')`, [auth.empresaId, auth.usuarioId]);
  });
  return input;
}

export async function generateBoletoPlan(auth: AuthContext, quoteId: string, input: z.infer<typeof boletoPlanSchema>) {
  return transaction(async (client) => {
    const { rows: [quote] } = await client.query<{ paciente_id: string | null }>(
      `select paciente_id from odonto.orcamentos where empresa_id=$1 and id=$2
        and status in ('aprovado','em_execucao','concluido') for update`, [auth.empresaId, quoteId],
    );
    if (!quote) throw notFound('Orcamento aprovado nao encontrado.');
    if (!quote.paciente_id) throw badRequest('Vincule o paciente antes de parcelar.');
    const repeated = await client.query('select 1 from odonto.paciente_financeiro_lancamentos where empresa_id=$1 and orcamento_id=$2 and boleto_operacao_id=$3',
      [auth.empresaId, quoteId, input.idempotencyKey]);
    if (repeated.rowCount) return;
    const { rows: [date] } = await client.query<{ today: string }>(
      `select (now() at time zone 'America/Sao_Paulo')::date::text as today`,
    );
    if (input.primeiroVencimento < date.today) throw badRequest('O primeiro vencimento nao pode ser retroativo.');
    await assertQuoteCompositionEditable(client, auth, quoteId);
    await syncUnpaidQuoteTitle(client, auth, quoteId, input.primeiroVencimento, 'boleto');
    const { rows: [title] } = await client.query<{ id: string; valor: string }>(
      `select id,valor::text from odonto.paciente_financeiro_lancamentos
        where empresa_id=$1 and orcamento_id=$2 and status<>'cancelado' for update`, [auth.empresaId, quoteId],
    );
    if (!title) throw conflict('Nao existe saldo para parcelar.');
    const installments = splitBoleto(Number(title.valor), input.parcelas, input.jurosPercentual);
    if (!installments) throw badRequest('O valor e insuficiente para a quantidade de parcelas.');
    const { rows: [config] } = await client.query<{ banco_id: string | null }>(
      `select configuracao->>'bancoId' as banco_id from odonto.empresa_boleto_cnab
        where empresa_id=$1 and configuracao->>'ativo'='true'`, [auth.empresaId],
    );
    const bankId = input.bancoId ?? await defaultReceiptBank(client, auth.empresaId, 'boleto') ?? config?.banco_id ?? null;
    if (bankId && !(await client.query('select 1 from odonto.bancos where id=$1 and empresa_id=$2 and ativo',
      [bankId, auth.empresaId])).rowCount) throw badRequest('Conta bancaria invalida ou inativa.');
    await client.query(`update odonto.paciente_financeiro_lancamentos set status='cancelado',cancelado_em=now(),updated_by=$3
      where id=$1 and empresa_id=$2`, [title.id, auth.empresaId, auth.usuarioId]);
    for (const [i, item] of installments.entries()) {
      await client.query(`insert into odonto.paciente_financeiro_lancamentos
        (empresa_id,paciente_id,orcamento_id,descricao,vencimento,valor,numero_parcela,total_parcelas,
         boleto_operacao_id,boleto_juros,boleto_banco_id,created_by,updated_by)
        values ($1,$2,$3,$4,$5::date+$6::int,$7,$8,$9,$10,$11,$12,$13,$13)`,
      [auth.empresaId, quote.paciente_id, quoteId, `Boleto #${quoteId.slice(0, 8).toUpperCase()} · ${i + 1}/${input.parcelas}`,
        input.primeiroVencimento, i * 30, item.valor, i + 1, input.parcelas, input.idempotencyKey, item.juros, bankId, auth.usuarioId]);
    }
    await client.query(`insert into odonto.audit_logs (empresa_id,usuario_id,entidade,entidade_id,acao,payload)
      values ($1,$2,'orcamento',$3,'parcelas_boleto_geradas',$4::jsonb)`,
    [auth.empresaId, auth.usuarioId, quoteId, JSON.stringify({ ...input, tituloSubstituido: title.id, valores: installments })]);
  });
}
