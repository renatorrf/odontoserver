import { PoolClient } from 'pg';
import { query, transaction } from '../../database/pool';
import { AuthContext } from '../../types/public';
import { badRequest, conflict, forbidden, notFound } from '../../utils/http-error';
import { validateProfessionalSlot, listProfessionalAvailability } from '../schedule/availability.service';
import { queueAppointmentPush } from '../portal-push/push.service';
import { noteAppointment, pendingProposalSql } from '../schedule/appointment-history';
import { defineProcedureAtStart, updateEventStatusInTransaction } from '../schedule/schedule.service';
import { ScheduleEventStatusInput } from '../schedule/schedule.schemas';
import { insertClinicalDocument, listClinicalDocuments } from '../patients/patient-tabs.service';
import { assertUnpaidAppointment } from '../finance/quote-titles';
import { pendingAttendanceSql } from '../schedule/pending-attendance';

type Db = { query: typeof query };
interface Appointment {
  id: string;
  inicio_em: string;
  fim_em: string;
  profissional_id: string;
  paciente_id: string;
  status: string;
  dia_inteiro: boolean;
  versao_horario: number;
  paciente_confirmou_em: string | null;
  profissional_confirmou_em: string | null;
  solicitacao_troca_em: string | null;
}
interface Proposal {
  id: string;
  inicio_em: string;
  fim_em: string;
  versao_horario: number;
}

const openStatuses = ['agendado', 'confirmado', 'atrasado'];
const zone = 'America/Sao_Paulo';

export function clinicDate(date = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function formatTime(value: string) {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: zone, dateStyle: 'short', timeStyle: 'short',
  }).format(new Date(value));
}

export async function requireProfessional(auth: AuthContext, db: Db = { query }) {
  if (auth.perfil !== 'dentista') throw forbidden('O portal exige um usuario com perfil Dentista.');
  const result = await db.query<{ id: string; nome: string }>(`
    select id,nome from odonto.profissionais
     where empresa_id=$1 and usuario_id=$2 and status='ativo'
     order by id limit 2`, [auth.empresaId, auth.usuarioId]);
  if (result.rows.length !== 1) throw forbidden('Solicite a clinica o vinculo do seu usuario ao cadastro profissional.');
  return result.rows[0];
}

async function appointmentFor(db: Db, auth: AuthContext, id: string, owner: { patient?: string; professional?: string },
  lock: boolean, allowedStatuses: string[] = openStatuses) {
  const { rows: [event] } = await db.query<Appointment>(`
    select e.id,e.inicio_em::text,e.fim_em::text,e.status::text,e.profissional_id,e.paciente_id,
           e.dia_inteiro,e.versao_horario,e.paciente_confirmou_em::text,e.profissional_confirmou_em::text,e.solicitacao_troca_em::text
      from odonto.agenda_eventos e
     where e.empresa_id=$1 and e.id=$2 and e.tipo='consulta'
       and ($3::uuid is null or e.profissional_id=$3)
       and ($4::uuid is null or e.paciente_id=$4)
     ${lock ? 'for update' : ''}`, [auth.empresaId, id, owner.professional ?? null, owner.patient ?? null]);
  if (!event) throw notFound('Consulta nao encontrada.');
  if (!allowedStatuses.includes(event.status)) throw conflict('A consulta nao permite esta operacao na situacao atual.');
  return event;
}

async function notifyPatient(db: PoolClient, auth: AuthContext, event: Appointment, title: string, message: string, expires?: string) {
  await db.query(`insert into odonto.notificacoes
    (empresa_id,paciente_id,agenda_evento_id,canal,tipo,titulo,mensagem,destinatario,status_envio,enviada_em,created_by)
    values ($1,$2,$3,'aplicativo','agenda_portal',$4,$5,'portal do paciente','enviada',now(),$6)`,
  [auth.empresaId,event.paciente_id,event.id,title,message,auth.usuarioId]);
  await queueAppointmentPush(db, event.id, 'paciente', 'Há uma atualização na sua agenda. Abra o portal para consultar.', expires);
}

async function activePatientAccount(db: Db, auth: AuthContext, patientId: string) {
  const result = await db.query(`select 1 from odonto.pacientes p
      join odonto.usuario_empresas ue on ue.usuario_id=p.usuario_id and ue.empresa_id=p.empresa_id and ue.perfil='paciente' and ue.ativo
      join odonto.usuarios u on u.id=ue.usuario_id and u.ativo
      where p.empresa_id=$1 and p.id=$2 and p.status='ativo'`, [auth.empresaId,patientId]);
  if (!result.rowCount) throw conflict('O paciente ainda nao tem acesso ativo ao portal. Solicite apoio da clinica.');
}

const certificateStatuses = ['em_atendimento', 'atendido', 'concluido'];

export async function professionalAgenda(auth: AuthContext, day: string, days: number, view: 'agenda'|'historico'|'pendentes' = 'agenda', appointmentId?: string) {
  const professional = await requireProfessional(auth);
  const [result,count] = await Promise.all([query(`
    select ae.id,ae.inicio_em as "inicioEm",ae.fim_em as "fimEm",ae.status::text,
           ae.dia_inteiro as "diaInteiro",ae.ausencia_profissional as "ausencia",
           ae.paciente_confirmou_em as "pacienteConfirmouEm",ae.profissional_confirmou_em as "profissionalConfirmouEm",
           ae.profissional_atraso_minutos as "atrasoMinutos",ae.solicitacao_troca_em as "solicitouTrocaEm",
           ae.versao_horario as "versaoHorario",
           p.nome as "pacienteNome", pending.proposta,
           (ae.paciente_id is not null and ae.status in ('em_atendimento','atendido','concluido')) as "podeEmitirAtestado",
           coalesce(extraction.items,'[]'::json) as extracoes,
           coalesce((select json_agg(ap.descricao order by ap.created_at)
             from odonto.agenda_evento_procedimentos ap where ap.empresa_id=ae.empresa_id and ap.agenda_evento_id=ae.id
               and ap.status not in ('cancelado','suspenso')),'[]'::json)
             as procedimentos
      from odonto.agenda_eventos ae
      left join odonto.pacientes p on p.id=ae.paciente_id and p.empresa_id=ae.empresa_id
      left join lateral (${pendingProposalSql}) pending on true
      left join lateral (
        select json_agg(json_build_object('agendaItemId',ap.id,'descricao',ap.descricao,
          'dentes',coalesce((select json_agg(json_build_object('numero',d.numero_dente,'denticao',d.tipo_denticao) order by d.numero_dente)
            from odonto.procedimento_dentes d where d.empresa_id=ap.empresa_id and d.agenda_item_id=ap.id),'[]'::json))
          order by ap.created_at) as items
        from odonto.agenda_evento_procedimentos ap
        where ae.status='em_atendimento' and ap.agenda_evento_id=ae.id and ap.empresa_id=ae.empresa_id
          and ap.extracao and ap.status not in ('cancelado','suspenso')
      ) extraction on true
      where ae.empresa_id=$1 and ae.profissional_id=$2
        and ($6::uuid is null or ae.id=$6)
        and (case when $5::text='pendentes' then (${pendingAttendanceSql}) else
          (ae.tipo='consulta' or ae.ausencia_profissional)
          and (($5='historico' and ae.status in ('atendido','concluido'))
            or ($5='agenda' and ae.status in ('agendado','confirmado','atrasado','em_espera','em_atendimento')))
          and ae.inicio_em < (($3::date+$4::int)::timestamp at time zone 'America/Sao_Paulo')
          and ae.fim_em > ($3::date::timestamp at time zone 'America/Sao_Paulo') end)
      order by case when $5='pendentes' then (ae.status='em_atendimento') end desc,
        case when $5='historico' then ae.inicio_em end desc,ae.inicio_em,ae.id limit 300`,
    [auth.empresaId,professional.id,day,days,view,appointmentId ?? null]),
    query<{ total:number }>(`select count(*)::int as total from odonto.agenda_eventos ae
      where ae.empresa_id=$1 and ae.profissional_id=$2 and ${pendingAttendanceSql}`, [auth.empresaId,professional.id]),
  ]);
  return { profissional:professional, atendimentos:result.rows, pendentes:count.rows[0].total };
}

export async function professionalProcedureOptions(auth: AuthContext, search: string) {
  await requireProfessional(auth);
  const { rows } = await query(`select id,nome,extracao from odonto.catalogo_procedimentos
    where empresa_id=$1 and ativo and (strpos(lower(nome),lower($2))>0 or strpos(lower(coalesce(codigo,'')),lower($2))>0)
    order by nome,id limit 30`, [auth.empresaId,search]);
  return rows;
}

export async function professionalAttendance(auth: AuthContext, id: string, version: number, input: ScheduleEventStatusInput,
  selection?: Parameters<typeof defineProcedureAtStart>[3]) {
  if (input.status !== 'em_atendimento' && input.status !== 'atendido') throw badRequest('Situacao nao permitida no portal.');
  await transaction(async (client) => {
    const professional = await requireProfessional(auth, client);
    const event = await appointmentFor(client, auth, id, { professional: professional.id }, true,
      [...openStatuses, 'em_espera', ...certificateStatuses]);
    if (event.versao_horario !== version) throw conflict('A consulta mudou. Atualize sua agenda.');
    if (event.status === input.status) return;
    if (input.status === 'em_atendimento' && clinicDate(new Date(event.inicio_em)) !== clinicDate()
      && !(Date.parse(event.fim_em) <= Date.now())) {
      throw badRequest('Nao e possivel iniciar um atendimento de uma data futura.');
    }
    if (input.status === 'em_atendimento') await defineProcedureAtStart(client,auth,id,selection);
    await updateEventStatusInTransaction(client, auth, id, input, 'portal_profissional');
  });
}

export async function professionalCertificates(auth: AuthContext, id: string) {
  return transaction(async (client) => {
    const professional = await requireProfessional(auth, client);
    const event = await appointmentFor(client, auth, id, { professional: professional.id }, true, certificateStatuses);
    if (!event.paciente_id) throw conflict('Vincule um paciente a consulta.');
    return listClinicalDocuments(auth, event.paciente_id,
      { agendamentoId: id, profissionalId: professional.id, tipo: 'atestado' }, client);
  });
}

export async function issueProfessionalCertificate(auth: AuthContext, id: string, input: { descricao: string; diasAfastamento: number }) {
  return transaction(async (client) => {
    const professional = await requireProfessional(auth, client);
    const event = await appointmentFor(client, auth, id, { professional: professional.id }, true, certificateStatuses);
    if (!event.paciente_id) throw conflict('Vincule um paciente a consulta.');
    return insertClinicalDocument(client, auth, event.paciente_id, {
      tipo: 'atestado', agendamentoId: id, profissionalId: professional.id, status: 'emitido', conteudo: input,
    });
  });
}

type ProfessionalAction =
  | { acao: 'confirmar'; versaoHorario: number }
  | { acao: 'chegada'; versaoHorario: number }
  | { acao: 'atraso'; minutos: number; versaoHorario: number }
  | { acao: 'troca'; motivo: string; versaoHorario: number };

export async function professionalAction(auth: AuthContext, id: string, input: ProfessionalAction) {
  await transaction(async (client) => {
    const professional = await requireProfessional(auth, client);
    const event = await appointmentFor(client, auth, id, { professional: professional.id }, true);
    if (event.versao_horario !== input.versaoHorario) throw conflict('A consulta mudou. Atualize sua agenda.');
    if (Date.parse(event.fim_em) < Date.now()) throw conflict('O horario da consulta ja terminou.');
    if (input.acao === 'confirmar') {
      if (event.profissional_confirmou_em) return;
      if (event.solicitacao_troca_em) throw conflict('Esta consulta tem uma troca em analise pela clinica.');
      await client.query('update odonto.agenda_eventos set profissional_confirmou_em=now(),updated_by=$3 where empresa_id=$1 and id=$2',
        [auth.empresaId,id,auth.usuarioId]);
      await noteAppointment(client,auth,id,'Disponibilidade confirmada pelo profissional via app.');
    } else if (input.acao === 'chegada') {
      if (clinicDate(new Date(event.inicio_em)) !== clinicDate()) throw badRequest('Registre a chegada apenas na data da consulta.');
      await noteAppointment(client,auth,id,'Chegada do paciente registrada pelo profissional via app.','em_espera');
      await client.query(`update odonto.agenda_eventos set status='em_espera',updated_by=$3 where empresa_id=$1 and id=$2`,
        [auth.empresaId,id,auth.usuarioId]);
    } else if (input.acao === 'atraso') {
      if (clinicDate(new Date(event.inicio_em)) !== clinicDate()) throw badRequest('Informe atraso somente para consultas de hoje.');
      await client.query(`update odonto.agenda_eventos set profissional_atraso_minutos=$3,updated_by=$4 where empresa_id=$1 and id=$2`,
        [auth.empresaId,id,input.minutos,auth.usuarioId]);
      await noteAppointment(client,auth,id,`Profissional informou atraso de ${input.minutos} min via app. Horario reservado mantido.`);
      await notifyPatient(client,auth,event,'Profissional informou atraso',
        `A estimativa de atraso é de ${input.minutos} min. O horário reservado continua ${formatTime(event.inicio_em)}.`, event.fim_em);
    } else {
      if (!event.paciente_id) throw conflict('Vincule um paciente a consulta.');
      if (event.solicitacao_troca_em) return;
      await assertUnpaidAppointment(client, auth, id);
      await client.query(`update odonto.agenda_eventos set solicitacao_troca_em=now(),profissional_confirmou_em=null,updated_by=$3 where empresa_id=$1 and id=$2`,
        [auth.empresaId,id,auth.usuarioId]);
      await noteAppointment(client,auth,id,`Troca de profissional solicitada via app: ${input.motivo}`);
      await notifyPatient(client,auth,event,'Consulta em revisão',
        'O profissional solicitou uma troca. A clínica vai revisar o atendimento e avisará se houver mudança no horário.');
    }
  });
}

export async function proposalAvailability(auth: AuthContext, id: string, date: string) {
  const professional = await requireProfessional(auth);
  const event = await appointmentFor({ query }, auth, id, { professional: professional.id }, false);
  if (event.dia_inteiro) throw conflict('Solicite a remarcacao de consultas de dia inteiro a clinica.');
  return listProfessionalAvailability(auth, {
    profissionalId: professional.id, inicio: date, dias: 1,
    duracaoMinutos: Math.round((Date.parse(event.fim_em)-Date.parse(event.inicio_em))/60_000),
    diaInteiro: false, ignorarEventoId: id,
  });
}

export async function proposeAppointmentTime(auth: AuthContext, id: string, startAt: string, version: number, reason?: string) {
  await transaction(async (client) => {
    const professional = await requireProfessional(auth, client);
    const event = await appointmentFor(client, auth, id, { professional:professional.id }, true);
    await assertUnpaidAppointment(client, auth, id);
    if (event.versao_horario !== version) throw conflict('A consulta mudou. Atualize sua agenda.');
    if (event.dia_inteiro) throw conflict('Solicite a remarcacao de consultas de dia inteiro a clinica.');
    await activePatientAccount(client,auth,event.paciente_id);
    const start = new Date(startAt);
    const end = new Date(start.getTime() + Date.parse(event.fim_em) - Date.parse(event.inicio_em));
    if (start.getTime() <= Date.now() || start.getTime() === Date.parse(event.inicio_em)) {
      throw badRequest('Escolha um novo horario futuro.');
    }
    await validateProfessionalSlot(client,auth,{ profissionalId:professional.id,inicioEm:start,fimEm:end,diaInteiro:false,ignorarEventoId:id });
    await client.query(`update odonto.agenda_propostas_horario set status='substituida',respondido_em=now(),respondido_por=$3
      where empresa_id=$1 and agenda_evento_id=$2 and status='pendente'`, [auth.empresaId,id,auth.usuarioId]);
    await client.query(`insert into odonto.agenda_propostas_horario
      (empresa_id,agenda_evento_id,versao_horario,inicio_em,fim_em,motivo,created_by)
      values ($1,$2,$3,$4,$5,$6,$7)`, [auth.empresaId,id,version,start.toISOString(),end.toISOString(),reason ?? null,auth.usuarioId]);
    await noteAppointment(client,auth,id,`Horário proposto via app: ${formatTime(startAt)}. Aguardando o paciente.${reason ? ' Motivo: '+reason : ''}`);
    await notifyPatient(client,auth,event,'Novo horário proposto',
      `Proposta para ${formatTime(startAt)}. Confirme ou recuse no portal. O horário atual não mudou.`,startAt);
  });
}

export async function respondToProposal(auth: AuthContext, eventId: string, proposalId: string, accept: boolean) {
  if (auth.perfil !== 'paciente' || !auth.pacienteId) throw forbidden();
  try {
    await transaction(async (client) => {
      const event = await appointmentFor(client,auth,eventId,{patient:auth.pacienteId!},true);
      const { rows: [proposal] } = await client.query<Proposal>(`
        select id,inicio_em::text,fim_em::text,versao_horario from odonto.agenda_propostas_horario
         where empresa_id=$1 and agenda_evento_id=$2 and id=$3 and status='pendente' and inicio_em>now()
         for update`, [auth.empresaId,eventId,proposalId]);
      if (!proposal || proposal.versao_horario !== event.versao_horario) {
        throw conflict('Esta proposta nao esta mais disponivel. Atualize sua agenda.');
      }
      if (accept) {
        await assertUnpaidAppointment(client, auth, eventId);
        await validateProfessionalSlot(client,auth,{
          profissionalId:event.profissional_id,inicioEm:new Date(proposal.inicio_em),fimEm:new Date(proposal.fim_em),
          diaInteiro:false,ignorarEventoId:eventId,
        });
        await noteAppointment(client,auth,eventId,`Paciente aceitou via app: de ${formatTime(event.inicio_em)} para ${formatTime(proposal.inicio_em)}.`,'confirmado');
        await client.query(`update odonto.agenda_eventos set inicio_em=$3,fim_em=$4,status='confirmado',
          confirmado_em=now(),lembrete_duas_horas_habilitado=true,notificar_aplicativo=true,
          lembrete_duas_horas_enviado_em=null,lembrete_tres_dias_enviado_em=null,updated_by=$5
          where empresa_id=$1 and id=$2`,[auth.empresaId,eventId,proposal.inicio_em,proposal.fim_em,auth.usuarioId]);
        // A change of slot invalidates prior confirmations; these two confirmations belong to the new slot.
        await client.query(`update odonto.agenda_eventos set paciente_confirmou_em=now(),profissional_confirmou_em=now()
          where empresa_id=$1 and id=$2`,[auth.empresaId,eventId]);
        await client.query(`insert into odonto.agenda_evento_remarcacoes
          (empresa_id,agenda_evento_id,inicio_anterior,fim_anterior,inicio_novo,fim_novo,motivo,created_by)
          values ($1,$2,$3,$4,$5,$6,'Proposta do profissional aceita pelo paciente via app',$7)`,
        [auth.empresaId,eventId,event.inicio_em,event.fim_em,proposal.inicio_em,proposal.fim_em,auth.usuarioId]);
        await client.query(`update odonto.alertas_retorno set retornar_em=($3::timestamptz at time zone 'America/Sao_Paulo')::date,updated_by=$4
         where empresa_id=$1 and agenda_evento_id=$2 and status='agendado'`,[auth.empresaId,eventId,proposal.inicio_em,auth.usuarioId]);
        await notifyPatient(client,auth,event,'Novo horário confirmado',`Sua consulta foi remarcada para ${formatTime(proposal.inicio_em)}.`);
      } else {
        await noteAppointment(client,auth,eventId,`Paciente recusou via app o horário ${formatTime(proposal.inicio_em)}. Horário original mantido.`);
      }
      await client.query(`update odonto.agenda_propostas_horario set status=$3,respondido_em=now(),respondido_por=$4
        where empresa_id=$1 and id=$2`,[auth.empresaId,proposalId,accept?'aceita':'recusada',auth.usuarioId]);
      await queueAppointmentPush(client,eventId,'dentista','O paciente respondeu à proposta de horário. Consulte sua agenda.');
    });
  } catch (error: unknown) {
    if ((error as { code?: string }).code === '23P01') throw conflict('O novo horario foi ocupado. Solicite outra proposta.');
    throw error;
  }
}

export async function createProfessionalAbsence(auth: AuthContext, day: string) {
  if (day < clinicDate()) throw badRequest('Selecione hoje ou uma data futura.');
  try {
    await transaction(async (client) => {
      const professional = await requireProfessional(auth, client);
      const booked = await client.query(`select 1 from odonto.agenda_eventos
        where empresa_id=$1 and profissional_id=$2 and status<>'cancelado'
          and inicio_em < (($3::date+1)::timestamp at time zone 'America/Sao_Paulo')
          and fim_em > ($3::date::timestamp at time zone 'America/Sao_Paulo') limit 1`,[auth.empresaId,professional.id,day]);
      if (booked.rowCount) throw conflict('Ha agendamentos nesse dia. Proponha a remarcacao ou solicite troca a clinica antes de marcar a ausencia.');
      const { rows: [absence] } = await client.query<{ id: string }>(`insert into odonto.agenda_eventos
        (empresa_id,profissional_id,tipo,titulo,inicio_em,fim_em,dia_inteiro,ausencia_profissional,created_by,updated_by)
        values ($1,$2,'compromisso','Ausência solicitada pelo profissional',
        ($3::date::timestamp at time zone 'America/Sao_Paulo'),(($3::date+1)::timestamp at time zone 'America/Sao_Paulo'),true,true,$4,$4)
        returning id`, [auth.empresaId,professional.id,day,auth.usuarioId]);
      await noteAppointment(client,auth,absence.id,'Ausência registrada pelo profissional via app.');
    });
  } catch (error: unknown) {
    if ((error as { code?: string }).code === '23P01') throw conflict('A data ja possui compromissos nesta agenda.');
    throw error;
  }
}

export async function removeProfessionalAbsence(auth: AuthContext, id: string) {
  await transaction(async (client) => {
    const professional = await requireProfessional(auth,client);
    const result = await client.query(`select 1 from odonto.agenda_eventos where empresa_id=$1 and id=$2 and profissional_id=$3
       and ausencia_profissional and status<>'cancelado' and fim_em>now() for update`,[auth.empresaId,id,professional.id]);
    if (!result.rowCount) throw notFound('Ausencia ativa nao encontrada.');
    await noteAppointment(client,auth,id,'Ausência retirada pelo profissional via app.','cancelado');
    await client.query(`update odonto.agenda_eventos set status='cancelado',updated_by=$3 where empresa_id=$1 and id=$2`,
      [auth.empresaId,id,auth.usuarioId]);
  });
}
