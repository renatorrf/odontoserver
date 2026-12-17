export const billableQuoteSql = "o.status in ('aprovado','em_execucao','concluido')";

// Only revenue depends on approval. Keep clinical counts and incurred costs.
export const procedureRevenueSql = `coalesce(sum(case when not exists (
  select 1 from odonto.orcamentos o
  where o.empresa_id=pr.empresa_id and not (${billableQuoteSql})
    and o.id in (
      select oi.orcamento_id from odonto.orcamento_itens oi where oi.id=pr.orcamento_item_id
      union all
      select e.orcamento_id from odonto.agenda_evento_procedimentos a
      join odonto.agenda_eventos e on e.id=a.agenda_evento_id and e.empresa_id=a.empresa_id
      where a.id=pr.agenda_item_id and a.empresa_id=pr.empresa_id
    )
) then pr.valor else 0 end),0)`;

export const billableTitleSql = `(fl.orcamento_id is null or exists (
  select 1 from odonto.orcamentos o
  where o.empresa_id=fl.empresa_id and o.id=fl.orcamento_id and ${billableQuoteSql}
))`;
