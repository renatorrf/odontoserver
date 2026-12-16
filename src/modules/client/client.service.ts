import { QueryResult } from 'pg';
import { query, transaction } from '../../database/pool';
import { AuthContext } from '../../types/public';
import { badRequest, conflict, forbidden, notFound } from '../../utils/http-error';
import { listProfessionalAvailability, validateProfessionalSlot } from '../schedule/availability.service';
import { sendScheduleNotification } from '../schedule/schedule-notification.service';
import { noteAppointment, pendingProposalSql } from '../schedule/appointment-history';
import { processPushQueue, queueAppointmentPush } from '../portal-push/push.service';

interface ClientAppointmentRow {
  id: string;
  inicio_em: Date;
  fim_em: Date;
  status: 'agendado' | 'confirmado' | 'atrasado' | 'em_espera' | 'em_atendimento' | 'atendido' | 'concluido' | 'faltou' | 'cancelado';
  profissional_id: string;
  profissional_nome: string;
  profissional_cor: string | null;
  retorno_ortodontico: boolean;
  paciente_confirmou_em: Date | null;
  profissional_atraso_minutos: number | null;
  solicitacao_troca_em: Date | null;
  versao_horario: number;
  proposta: { id: string; inicioEm: string; fimEm: string } | null;
  procedimentos: Array<{ descricao: string }>;
}

function assertPatient(auth: AuthContext): asserts auth is AuthContext & { pacienteId: string } {
  if (auth.perfil !== 'paciente' || !auth.pacienteId) {
    throw forbidden();
  }
}

function mapClientAppointment(row: ClientAppointmentRow) {
  const canConfirm = ['agendado', 'confirmado', 'atrasado'].includes(row.status) && row.fim_em.getTime() >= Date.now();
  return {
    id: row.id,
    inicioEm: row.inicio_em.toISOString(),
    fimEm: row.fim_em.toISOString(),
    status: row.status,
    profissionalId: row.profissional_id,
    profissionalNome: row.profissional_nome,
    profissionalCor: row.profissional_cor,
    retornoOrtodontico: row.retorno_ortodontico,
    confirmacaoNecessaria: canConfirm && !row.paciente_confirmou_em,
    podeRemarcar: canConfirm && row.retorno_ortodontico && !row.proposta && row.status !== 'atrasado',
    pacienteConfirmouEm: row.paciente_confirmou_em?.toISOString() ?? null,
    atrasoMinutos: row.profissional_atraso_minutos,
    trocaSolicitada: Boolean(row.solicitacao_troca_em),
    versaoHorario: row.versao_horario,
    proposta: row.proposta,
    procedimentos: row.procedimentos,
  };
}

async function findClientAppointment(
  runQuery: (text: string, values: unknown[]) => Promise<QueryResult<ClientAppointmentRow>>,
  auth: AuthContext & { pacienteId: string },
  id: string,
  lock = false,
  includePast = false,
) {
  if (lock) {
    await runQuery(
      `select ae.* from odonto.agenda_eventos ae
        where ae.id = $1 and ae.empresa_id = $2 and ae.paciente_id = $3
        for update`,
      [id, auth.empresaId, auth.pacienteId],
    );
  }
  const result = await runQuery(
    `select ae.id, ae.inicio_em, ae.fim_em, ae.status::text,
            ae.profissional_id, p.nome as profissional_nome, p.cor_agenda as profissional_cor,
            ae.retorno_ortodontico, ae.paciente_confirmou_em, ae.profissional_atraso_minutos,
            ae.solicitacao_troca_em, ae.versao_horario, pr.proposta,
            coalesce(
              json_agg(json_build_object('descricao', aep.descricao) order by aep.descricao)
                filter (where aep.id is not null),
              '[]'::json
            ) as procedimentos
       from odonto.agenda_eventos ae
       join odonto.profissionais p on p.id = ae.profissional_id and p.empresa_id = ae.empresa_id
       left join lateral (${pendingProposalSql}) pr on true
       left join odonto.agenda_evento_procedimentos aep
         on aep.agenda_evento_id = ae.id and aep.empresa_id = ae.empresa_id
      where ae.id = $1 and ae.empresa_id = $2 and ae.paciente_id = $3
        and ae.tipo = 'consulta'
        and ($4::boolean or (ae.status in ('agendado', 'confirmado','atrasado')
          and (ae.fim_em >= now() or pr.proposta is not null)))
      group by ae.id, p.nome, p.cor_agenda,pr.proposta`,
    [id, auth.empresaId, auth.pacienteId, includePast],
  );
  if (!result.rowCount) throw notFound('Agendamento nao encontrado.');
  return result.rows[0];
}

export async function getClientAppointment(auth: AuthContext, id: string) {
  assertPatient(auth);
  return mapClientAppointment(await findClientAppointment(query<ClientAppointmentRow>,auth,id,false,true));
}

export async function getClientProfile(auth: AuthContext) {
  if (auth.perfil !== 'paciente' || !auth.pacienteId) {
    throw forbidden();
  }

  const result = await query(
    `
      select
        p.id,
        p.nome,
        p.apelido,
        p.nascimento,
        p.cpf,
        p.rg,
        p.status,
        e.nome_fantasia as empresa_nome,
        c.celular,
        c.email,
        pe.cidade,
        pe.estado
      from odonto.pacientes p
      inner join odonto.empresas e on e.id = p.empresa_id
      left join odonto.paciente_contatos c on c.paciente_id = p.id
      left join odonto.paciente_enderecos pe on pe.paciente_id = p.id and pe.principal = true
      where p.id = $1
        and p.empresa_id = $2
        and p.status = 'ativo'
      limit 1
    `,
    [auth.pacienteId, auth.empresaId],
  );
  const patient = result.rows[0];

  if (!patient) {
    throw notFound('Paciente nao encontrado.');
  }

  return {
    id: patient.id,
    nome: patient.nome,
    apelido: patient.apelido,
    nascimento: patient.nascimento,
    cpf: patient.cpf,
    rg: patient.rg,
    status: patient.status,
    empresaNome: patient.empresa_nome,
    contato: {
      celular: patient.celular,
      email: patient.email,
    },
    endereco: {
      cidade: patient.cidade,
      estado: patient.estado,
    },
    senhaTemporaria: Boolean(auth.senhaTemporaria),
  };
}

export async function listClientProcedures(auth: AuthContext) {
  if (auth.perfil !== 'paciente' || !auth.pacienteId) {
    throw forbidden();
  }

  const result = await query<{
    id: string;
    data_procedimento: string;
    descricao: string;
    dente: string | null;
    profissional_nome: string | null;
    valor: string | null;
    observacoes: string | null;
  }>(
    `
      with historico as (
        select pr.id, pr.data_procedimento, pr.descricao, pr.dente,
               coalesce(p.nome, pr.profissional_nome) as profissional_nome, pr.valor, pr.observacoes,
               coalesce(pr.realizado_em, pr.created_at) as registrado_em
          from odonto.procedimentos_realizados pr
          left join odonto.profissionais p on p.id = pr.profissional_id and p.empresa_id = pr.empresa_id
         where pr.empresa_id = $1 and pr.paciente_id = $2
        union all
        select aep.id, (coalesce(ae.fim_atendimento_em, ae.inicio_em) at time zone 'America/Sao_Paulo')::date,
               aep.descricao, null::text, p.nome, aep.valor, null::text, coalesce(ae.fim_atendimento_em, ae.inicio_em)
          from odonto.agenda_evento_procedimentos aep
          join odonto.agenda_eventos ae on ae.id = aep.agenda_evento_id and ae.empresa_id = aep.empresa_id
          left join odonto.profissionais p on p.id = ae.profissional_id and p.empresa_id = ae.empresa_id
         where ae.empresa_id = $1 and ae.paciente_id = $2 and ae.tipo = 'consulta'
           and ae.status in ('atendido', 'concluido') and aep.status not in ('cancelado', 'suspenso')
           and not exists (
             select 1 from odonto.procedimentos_realizados pr
              where pr.empresa_id = ae.empresa_id and pr.paciente_id = ae.paciente_id and pr.agenda_item_id = aep.id
           )
      )
      select id, to_char(h.data_procedimento, 'YYYY-MM-DD') as data_procedimento, descricao, dente,
             profissional_nome, valor, observacoes
        from historico h
       order by h.data_procedimento desc, registrado_em desc, id
    `,
    [auth.empresaId, auth.pacienteId],
  );

  return result.rows.map((row) => ({
    id: row.id,
    dataProcedimento: row.data_procedimento,
    descricao: row.descricao,
    dente: row.dente,
    profissionalNome: row.profissional_nome,
    valor: row.valor,
    observacoes: row.observacoes,
  }));
}

export async function listClientAppointments(auth: AuthContext) {
  assertPatient(auth);

  const result = await query<ClientAppointmentRow>(
    `
      select
        ae.id,
        ae.inicio_em,
        ae.fim_em,
        ae.status::text,
        ae.profissional_id,
        p.nome as profissional_nome,
        p.cor_agenda as profissional_cor,
        ae.retorno_ortodontico,
        ae.paciente_confirmou_em,ae.profissional_atraso_minutos,ae.solicitacao_troca_em,ae.versao_horario,pr.proposta,
        coalesce(
          json_agg(
            json_build_object('descricao', aep.descricao)
            order by aep.descricao
          ) filter (where aep.id is not null),
          '[]'::json
        ) as procedimentos
      from odonto.agenda_eventos ae
      inner join odonto.profissionais p on p.id = ae.profissional_id and p.empresa_id = ae.empresa_id
      left join lateral (${pendingProposalSql}) pr on true
      left join odonto.agenda_evento_procedimentos aep on aep.agenda_evento_id = ae.id and aep.empresa_id = ae.empresa_id
      where ae.empresa_id = $1
        and ae.paciente_id = $2
        and ae.tipo = 'consulta'
        and ((ae.status in ('agendado','confirmado','atrasado') and (ae.fim_em >= now() or pr.proposta is not null))
          or ae.status in ('em_espera','em_atendimento')
          or (ae.status in ('atendido','concluido','faltou','cancelado')
            and ae.inicio_em >= date_trunc('day', now() at time zone 'America/Sao_Paulo') at time zone 'America/Sao_Paulo'))
      group by ae.id, p.nome, p.cor_agenda,pr.proposta
      order by ae.inicio_em
      limit 50
    `,
    [auth.empresaId, auth.pacienteId],
  );

  return result.rows.map(mapClientAppointment);
}

export async function confirmClientAppointment(auth: AuthContext, id: string, version?: number) {
  assertPatient(auth);
  const confirmed = await transaction(async (client) => {
    const appointment = await findClientAppointment(
      (text, values) => client.query<ClientAppointmentRow>(text, values),
      auth,
      id,
      true,
    );
    if ((version != null && appointment.versao_horario !== version) || (version == null && appointment.versao_horario > 1)) {
      throw conflict('A consulta mudou. Atualize a pagina antes de confirmar.');
    }
    if (appointment.fim_em.getTime() < Date.now()) throw conflict('O horario da consulta ja terminou.');
    if (appointment.paciente_confirmou_em) return false;
    await noteAppointment(client,auth,id,'Presença confirmada pelo paciente via app.',
      appointment.status === 'agendado' ? 'confirmado' : undefined);
    await client.query(
      `update odonto.agenda_eventos
          set status = case when status='agendado' then 'confirmado' else status end,
              confirmado_em=coalesce(confirmado_em,now()), paciente_confirmou_em=now(),
              lembrete_duas_horas_habilitado=true, notificar_aplicativo=true, updated_by = $4
        where id = $1 and empresa_id = $2 and paciente_id = $3`,
      [id, auth.empresaId, auth.pacienteId, auth.usuarioId],
    );
    await queueAppointmentPush(client,id,'dentista','Um paciente confirmou presença. Consulte sua agenda.',appointment.fim_em.toISOString(),'Presença confirmada');
    await client.query(
      `insert into odonto.notificacoes (
         empresa_id, paciente_id, agenda_evento_id, canal, tipo, titulo, mensagem,
         destinatario, status_envio, enviada_em, created_by
       ) values (
         $1, $2, $3, 'aplicativo', 'confirmacao_paciente', 'Horario confirmado',
         'Sua presença foi confirmada no portal. O horário reservado na clínica foi mantido.',
         'portal do paciente', 'enviada', now(), $4
       )`,
      [auth.empresaId, auth.pacienteId, id, auth.usuarioId],
    );
    return true;
  });
  if (confirmed) await processPushQueue(id, 'dentista').catch(() => console.error('portal confirmation push failed'));
  return mapClientAppointment(await findClientAppointment((text, values) => query<ClientAppointmentRow>(text, values), auth, id));
}

export async function listClientAppointmentAvailability(
  auth: AuthContext,
  id: string,
  startDate: string,
  days: number,
) {
  assertPatient(auth);
  const appointment = await findClientAppointment((text, values) => query<ClientAppointmentRow>(text, values), auth, id);
  if (!appointment.retorno_ortodontico || appointment.proposta) {
    throw badRequest('Este agendamento nao permite remarcacao pelo portal.');
  }
  const durationMinutes = Math.max(
    5,
    Math.round((appointment.fim_em.getTime() - appointment.inicio_em.getTime()) / 60_000),
  );
  return listProfessionalAvailability(auth, {
    profissionalId: appointment.profissional_id,
    inicio: startDate,
    dias: days,
    duracaoMinutos: durationMinutes,
    diaInteiro: false,
    ignorarEventoId: id,
  });
}

export async function rescheduleClientAppointment(auth: AuthContext, id: string, startAt: string) {
  assertPatient(auth);
  const start = new Date(startAt);
  if (start.getTime() <= Date.now()) throw badRequest('Selecione um horario futuro.');

  await transaction(async (client) => {
    const appointment = await findClientAppointment(
      (text, values) => client.query<ClientAppointmentRow>(text, values),
      auth,
      id,
      true,
    );
    if (!appointment.retorno_ortodontico || appointment.proposta) {
      throw badRequest('Este agendamento nao permite remarcacao pelo portal.');
    }
    await assertUnpaidAppointment(client, auth, id);
    const durationMilliseconds = appointment.fim_em.getTime() - appointment.inicio_em.getTime();
    const end = new Date(start.getTime() + durationMilliseconds);
    await validateProfessionalSlot(client, auth, {
      profissionalId: appointment.profissional_id,
      inicioEm: start,
      fimEm: end,
      diaInteiro: false,
      ignorarEventoId: id,
    });
    const updated = await client.query(
      `update odonto.agenda_eventos
          set inicio_em = $4, fim_em = $5, status = 'confirmado', confirmado_em = now(),
              lembrete_duas_horas_enviado_em = null, lembrete_tres_dias_enviado_em = null,
              updated_by = $6
        where id = $1 and empresa_id = $2 and paciente_id = $3
          and status in ('agendado', 'confirmado')`,
      [id, auth.empresaId, auth.pacienteId, start.toISOString(), end.toISOString(), auth.usuarioId],
    );
    if (!updated.rowCount) throw conflict('O agendamento nao esta mais disponivel para remarcacao.');
    await client.query(`update odonto.agenda_eventos set paciente_confirmou_em=now(),notificar_aplicativo=true,
       lembrete_duas_horas_habilitado=true where id=$1 and empresa_id=$2`, [id,auth.empresaId]);
    await queueAppointmentPush(client,id,'dentista','Um retorno foi remarcado pelo paciente. Consulte sua agenda.',end.toISOString());
    await client.query(
      `insert into odonto.agenda_evento_remarcacoes (
         empresa_id, agenda_evento_id, inicio_anterior, fim_anterior,
         inicio_novo, fim_novo, motivo, created_by
       ) values ($1, $2, $3, $4, $5, $6, 'Alterado pelo paciente no portal', $7)`,
      [auth.empresaId, id, appointment.inicio_em, appointment.fim_em,
        start.toISOString(), end.toISOString(), auth.usuarioId],
    );
    if (appointment.status !== 'confirmado') {
      await client.query(
        `insert into odonto.agenda_evento_status_historico (
           empresa_id, agenda_evento_id, status_anterior, status_novo, justificativa, created_by
         ) values ($1, $2, $3, 'confirmado', 'Novo horario escolhido pelo paciente', $4)`,
        [auth.empresaId, id, appointment.status, auth.usuarioId],
      );
    }
    await client.query(
      `update odonto.alertas_retorno
          set retornar_em = ($3::timestamptz at time zone 'America/Sao_Paulo')::date,
              status = 'agendado', updated_by = $4
        where empresa_id = $1 and agenda_evento_id = $2`,
      [auth.empresaId, id, start.toISOString(), auth.usuarioId],
    );
  });
  await sendScheduleNotification(id, 'remarcacao_agendamento', auth.usuarioId);
  return mapClientAppointment(await findClientAppointment((text, values) => query<ClientAppointmentRow>(text, values), auth, id));
}

export async function listClientNotifications(auth: AuthContext) {
  if (auth.perfil !== 'paciente' || !auth.pacienteId) {
    throw forbidden();
  }

  const result = await query(
    `
      select id, agenda_evento_id, canal::text, titulo, mensagem, status_envio::text,
             enviada_em, lida_em, created_at
       from odonto.notificacoes
       where empresa_id = $1
         and paciente_id = $2
         and canal = 'aplicativo'
         and status_envio = 'enviada'
       order by created_at desc
       limit 100
    `,
    [auth.empresaId, auth.pacienteId],
  );
  return result.rows.map((row) => ({
    id: row.id,
    agendaEventoId: row.agenda_evento_id,
    canal: row.canal,
    titulo: row.titulo,
    mensagem: row.mensagem,
    statusEnvio: row.status_envio,
    enviadaEm: row.enviada_em,
    lidaEm: row.lida_em,
    criadaEm: row.created_at,
  }));
}

export async function markClientNotificationRead(auth: AuthContext, id: string): Promise<void> {
  if (auth.perfil !== 'paciente' || !auth.pacienteId) {
    throw forbidden();
  }

  const result = await query(
    `
      update odonto.notificacoes
         set lida_em = coalesce(lida_em, now())
       where id = $1 and empresa_id = $2 and paciente_id = $3
    `,
    [id, auth.empresaId, auth.pacienteId],
  );
  if (!result.rowCount) {
    throw notFound('Notificacao nao encontrada.');
  }
}
import { assertUnpaidAppointment } from '../finance/quote-titles';
