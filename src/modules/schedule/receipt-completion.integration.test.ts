import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { pool } from '../../database/pool';
import { AuthContext } from '../../types/public';
import { assertNoQuoteReceipts } from '../finance/quote-titles';
import { completeAppointmentFromReceipt } from './schedule.service';
import { ScheduleStatus } from './schedule-status';

test('receipt completion respects clinical status and locks only active receipts', async () => {
  const client = await pool.connect();
  const auth = { empresaId: randomUUID(), usuarioId: randomUUID(), perfil: 'gestor' } as AuthContext;
  const patient = randomUUID();
  await client.query('begin');
  try {
    await client.query("insert into odonto.empresas(id,nome_fantasia) values($1,'Recebimento QA')", [auth.empresaId]);
    await client.query("insert into odonto.usuarios(id,nome,login,senha_hash) values($1::uuid,'Recebimento QA',$1::uuid::text,'not-a-login')", [auth.usuarioId]);
    await client.query("insert into odonto.pacientes(id,empresa_id,nome) values($1,$2,'Paciente QA')", [patient,auth.empresaId]);
    const { rows: [professional] } = await client.query<{ id: string }>(
      "insert into odonto.profissionais(empresa_id,nome) values($1,'Profissional QA') returning id", [auth.empresaId],
    );
    const createAppointment = async (days: number, status: ScheduleStatus = 'agendado') => {
      const { rows: [event] } = await client.query<{ id: string }>(`
        insert into odonto.agenda_eventos(empresa_id,paciente_id,profissional_id,tipo,titulo,inicio_em,fim_em,status)
        values($1,$2,$3,'consulta','QA',now()+$4::int*interval '1 day',
          now()+$4::int*interval '1 day'+interval '30 minutes',$5)
        returning id`, [auth.empresaId,patient,professional.id,days,status]);
      return event.id;
    };
    const attended = await createAppointment(-1);
    const future = await createAppointment(1);
    const missed = await createAppointment(-2, 'faltou');
    const extraction = await createAppointment(-3);
    await client.query(`insert into odonto.agenda_evento_procedimentos
      (empresa_id,agenda_evento_id,descricao,extracao) values($1,$2,'Extracao QA',true)`, [auth.empresaId,extraction]);
    const { rows: [quote] } = await client.query<{ id: string }>(`
      insert into odonto.orcamentos(empresa_id,paciente_id,nome_contato,whatsapp)
        values($1,$2,'Paciente QA','34999990000') returning id`, [auth.empresaId,patient]);
    const { rows: [title] } = await client.query<{ id: string }>(`
      insert into odonto.paciente_financeiro_lancamentos(empresa_id,paciente_id,orcamento_id,descricao,vencimento,valor)
        values($1,$2,$3,'QA',current_date,100) returning id`, [auth.empresaId,patient,quote.id]);
    await assertNoQuoteReceipts(client, auth, quote.id);
    const { rows: [payment] } = await client.query<{ id: string }>(`
      insert into odonto.paciente_financeiro_pagamentos(empresa_id,lancamento_id,valor,forma_pagamento)
        values($1,$2,30,'pix') returning id`, [auth.empresaId,title.id]);
    await assert.rejects(assertNoQuoteReceipts(client, auth, quote.id), /recebimento registrado/);
    await assertNoQuoteReceipts(client, { ...auth, empresaId: randomUUID() }, quote.id);
    assert.equal(await completeAppointmentFromReceipt(client,auth,attended,'agendado',payment.id), true);
    assert.equal(await completeAppointmentFromReceipt(client,auth,attended,'atendido',payment.id), false);
    assert.equal(await completeAppointmentFromReceipt(client,auth,future,'agendado',payment.id), false);
    assert.equal(await completeAppointmentFromReceipt(client,auth,missed,'faltou',payment.id), false);
    assert.equal(await completeAppointmentFromReceipt(client,auth,extraction,'agendado',payment.id), false);
    const { rows: history } = await client.query(`
      select agenda_evento_id,status_novo from odonto.agenda_evento_status_historico where empresa_id=$1`, [auth.empresaId]);
    assert.deepEqual(history, [{ agenda_evento_id: attended, status_novo: 'atendido' }]);
    await client.query(`update odonto.paciente_financeiro_pagamentos
      set estornado_em=now(),estornado_por=$2,justificativa_estorno='Teste de estorno' where id=$1`, [payment.id,auth.usuarioId]);
    await assertNoQuoteReceipts(client, auth, quote.id);
  } finally {
    await client.query('rollback');
    client.release();
    await pool.end();
  }
});
