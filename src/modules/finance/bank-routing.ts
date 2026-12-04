import { PoolClient } from 'pg';

export async function defaultReceiptBank(client: PoolClient, empresaId: string, method: string): Promise<string | null> {
  const { rows } = await client.query<{ banco_id: string }>(
    `select r.banco_id from odonto.banco_formas_recebimento r
       join odonto.bancos b on b.id = r.banco_id and b.empresa_id = r.empresa_id and b.ativo
      where r.empresa_id = $1 and r.forma_pagamento = $2`,
    [empresaId, method],
  );
  return rows[0]?.banco_id ?? null;
}
