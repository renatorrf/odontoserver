import { billableTitleSql, procedureRevenueSql } from './billable-quote';
import { query } from '../../database/pool';
import { ReportQuery } from './management.schemas';

interface MarginRow {
  mes: string;
  chave: string;
  nome: string;
  quantidade: string;
  producao: string;
  custos: string;
  faturado: string;
  recebido: string;
}

export const procedureMarginSql = `
  with months as (
    select generate_series(date_trunc('month', $2::date) - interval '1 month',
                           date_trunc('month', $3::date), interval '1 month')::date as mes
  ), bounds as (
    select min(mes) as inicio, max(mes) + interval '1 month' as fim from months
  ), production as (
    select date_trunc('month', pr.data_procedimento)::date as mes,
           coalesce(cp.id::text, 'descricao:' || lower(pr.descricao)) as chave,
           max(coalesce(cp.nome, pr.descricao)) as nome, count(*) as quantidade,
           ${procedureRevenueSql} as producao,
           sum(coalesce(cp.custo_variavel, 0) + coalesce(fl.valor_comissao,
             case c.tipo when 'porcentagem' then round(coalesce(pr.valor, 0) * c.percentual_geral / 100, 2)
                         when 'valor_fixo' then c.valor_fixo end, 0)) as custos
      from odonto.procedimentos_realizados pr
      left join odonto.catalogo_procedimentos cp on cp.id = pr.catalogo_procedimento_id and cp.empresa_id = pr.empresa_id
      left join odonto.financeiro_lancamentos fl on fl.procedimento_realizado_id = pr.id and fl.empresa_id = pr.empresa_id
      left join lateral (
        select tipo, percentual_geral, valor_fixo from odonto.profissional_comissoes c
         where c.empresa_id = pr.empresa_id and c.profissional_id = pr.profissional_id and c.ativo
           and pr.data_procedimento >= c.valido_desde and (c.valido_ate is null or pr.data_procedimento <= c.valido_ate)
         order by c.valido_desde desc, c.created_at desc limit 1
      ) c on true
      cross join bounds b
     where pr.empresa_id = $1 and pr.data_procedimento >= b.inicio and pr.data_procedimento < b.fim
     group by 1, 2
  ), movements as (
    select fl.orcamento_id, fl.created_at as quando, fl.valor as faturado, 0::numeric as recebido
      from odonto.paciente_financeiro_lancamentos fl
     where fl.empresa_id = $1 and fl.status <> 'cancelado' and ${billableTitleSql}
    union all
    select fl.orcamento_id, v.quando, 0, v.valor
      from odonto.paciente_financeiro_pagamentos pg
      join odonto.paciente_financeiro_lancamentos fl on fl.id = pg.lancamento_id and fl.empresa_id = pg.empresa_id
      cross join lateral (values (pg.pago_em, pg.valor), (pg.estornado_em, -pg.valor)) v(quando, valor)
     where pg.empresa_id = $1
  ), finance as (
    select date_trunc('month', m.quando at time zone 'America/Sao_Paulo')::date as mes,
           m.orcamento_id, sum(m.faturado) as faturado, sum(m.recebido) as recebido
      from movements m cross join bounds b
     where m.quando >= (b.inicio::timestamp at time zone 'America/Sao_Paulo')
       and m.quando < (b.fim at time zone 'America/Sao_Paulo')
     group by 1, 2
  ), weights as (
    select oi.orcamento_id, coalesce(cp.id::text, 'descricao:' || lower(oi.descricao)) as chave,
           max(coalesce(cp.nome, oi.descricao)) as nome, sum(greatest(oi.valor_total - oi.desconto_valor, 0)) as peso
      from (select distinct orcamento_id from finance where orcamento_id is not null) f
      join odonto.orcamentos o on o.id = f.orcamento_id and o.empresa_id = $1
      join odonto.orcamento_itens oi on oi.orcamento_id = o.id
      left join odonto.catalogo_procedimentos cp on cp.id = oi.catalogo_procedimento_id and cp.empresa_id = o.empresa_id
     where not oi.cortesia
     group by 1, 2
    having sum(greatest(oi.valor_total - oi.desconto_valor, 0)) > 0
  ), allocation as (
    select *, sum(peso) over (partition by orcamento_id) as total,
           sum(peso) over (partition by orcamento_id order by chave) as acumulado
      from weights
  ), combined as (
    select mes, chave, nome, quantidade, producao, custos, 0::numeric as faturado, 0::numeric as recebido
      from production
    union all
    select f.mes, coalesce(a.chave, 'sem-vinculo'), coalesce(a.nome, 'Sem procedimento vinculado'),
           0, 0, 0,
           coalesce(round(f.faturado * a.acumulado / a.total, 2) - round(f.faturado * (a.acumulado - a.peso) / a.total, 2), f.faturado),
           coalesce(round(f.recebido * a.acumulado / a.total, 2) - round(f.recebido * (a.acumulado - a.peso) / a.total, 2), f.recebido)
      from finance f left join allocation a on a.orcamento_id = f.orcamento_id
  )
  select to_char(m.mes, 'YYYY-MM-DD') as mes, c.chave, max(c.nome) as nome,
         sum(c.quantidade) as quantidade, sum(c.producao) as producao, sum(c.custos) as custos,
         sum(c.faturado) as faturado, sum(c.recebido) as recebido
    from months m left join combined c on c.mes = m.mes
   group by m.mes, c.chave order by m.mes, c.chave
`;

export async function getProcedureMargin(empresaId: string, input: ReportQuery) {
  const { rows } = await query<MarginRow>(procedureMarginSql, [empresaId, input.inicio, input.fim]);
  const months = new Map<string, Array<{
    chave: string; nome: string; quantidade: number; producao: number; custos: number; faturado: number; recebido: number;
  }>>();
  for (const row of rows) {
    const items = months.get(row.mes) ?? [];
    if (row.chave) items.push({
      chave: row.chave, nome: row.nome, quantidade: Number(row.quantidade),
      producao: Number(row.producao), custos: Number(row.custos),
      faturado: Number(row.faturado), recebido: Number(row.recebido),
    });
    months.set(row.mes, items);
  }
  return [...months].map(([mes, itens]) => ({ mes, itens }));
}
