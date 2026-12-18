// A marca pública pode ser diferente do nome fantasia cadastrado na empresa (alias e).
export const clinicDisplayNameSql = `coalesce(
  (select nullif(trim(ic.identidade->>'nome'), '')
     from odonto.identidade_clinica ic where ic.empresa_id = e.id),
  e.nome_fantasia
)`;
