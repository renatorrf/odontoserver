import { PoolClient } from 'pg';
import { Tooth } from '../dental/dental.rules';
import { completeExtractions } from '../dental/dental.service';
import { syncScheduledItems, syncQuoteFromSchedule } from '../dental/schedule-dental-sync';
import { query, transaction } from '../../database/pool';
import { AuthContext } from '../../types/public';
import { badRequest, conflict, forbidden, notFound } from '../../utils/http-error';
import { optionalText } from '../../utils/normalize';
import {
  ReturnAlertInput,
  ReturnAlertQuery,
  ReturnAlertStatusInput,
  ScheduleEventInput,
  ScheduleEventStatusInput,
  ScheduleQuery,
} from './schedule.schemas';
import { assertBookablePeriod, validateProfessionalSlot } from './availability.service';
import { sendScheduleNotification } from './schedule-notification.service';
import { scheduleStatusTransitions, ScheduleStatus } from './schedule-status';
import { anamnesisAlertLabels } from '../patients/anamnesis.config';
import { resolveAutomaticOrthodonticReturn } from './orthodontic-return.service';
import { createOrLinkAgendaPreRegistration } from '../patients/patient.service';
import { assertNoQuoteReceipts, assertQuoteCompositionEditable, readQuoteComposition, syncUnpaidQuoteTitle } from '../finance/quote-titles';
import { hasAccessPermission } from '../access/access-control.service';
import { noteAppointment, pendingProposalSql } from './appointment-history';

interface EventRow {
  id: string;
  bloqueado_por_recebimento: boolean;
  paciente_confirmou_em: string | null;
  profissional_confirmou_em: string | null;
  profissional_atraso_minutos: number | null;
  solicitacao_troca_em: string | null;
  ausencia_profissional: boolean;
  proposta: { id: string; inicioEm: string; fimEm: string } | null;
  tipo: 'consulta' | 'compromisso';
  profissional_id: string | null;
  profissional_nome: string | null;
  profissional_cor: string | null;
  paciente_id: string | null;
  paciente_nome: string | null;
  paciente_celular: string | null;
  paciente_email: string | null;
  titulo: string;
  categoria: string | null;
  observacoes: string | null;
  observacoes_procedimentos: string | null;
  observacoes_procedimentos_updated_at: string | null;
  observacoes_procedimentos_responsavel: string | null;
  inicio_em: string;
  fim_em: string;
  dia_inteiro: boolean;
  primeira_consulta: boolean;
  status: string;
  orcamento_id: string | null;
  orcamento_status: string | null;
  orcamento_numero: string | null;
  orcamento_valor: string | null;
  orcamento_saldo: string | null;
  titulo_financeiro_id: string | null;
  proxima_parcela: number | null;
  proxima_parcela_total: number | null;
  proxima_parcela_saldo: string | null;
  proxima_parcela_banco_id: string | null;
  boleto_parcelado: boolean;
  proximo_vencimento: string | null;
  alerta_anamnese: boolean;
  anamnese_atualizada_em: string | null;
  anamnese_alertas: string[];
  confirmado_em: string | null;
  inicio_atendimento_em: string | null;
  fim_atendimento_em: string | null;
  justificativa_status: string | null;
  confirmacao_envio: string | null;
  lembrete_envio: string | null;
  procedimentos: Array<{
    id: string;
    extracao: boolean;
    emiteContrato?: boolean;
    formaCobranca: string;
    dentes: Tooth[];
    catalogoProcedimentoId: string | null;
    descricao: string;
    cortesia: boolean;
    cortesiaJustificativa: string | null;
    valor: string | null;
    quantidade: number;
    duracaoMinutos: number;
    status: string;
  }>;
  historico_status: Array<{
    id: string;
    statusAnterior: string | null;
    statusNovo: string;
    justificativa: string | null;
    responsavelNome: string | null;
    alteradoEm: string;
  }>;
}

interface AlertRow {
  id: string;
  paciente_id: string;
  paciente_nome: string;
  paciente_celular: string | null;
  profissional_id: string | null;
  profissional_nome: string | null;
  motivo: string;
  retornar_em: string;
  observacoes: string | null;
  status: string;
  agenda_evento_id: string | null;
}

async function resolveEventPatient(
  client: PoolClient,
  auth: AuthContext,
  input: ScheduleEventInput,
): Promise<ScheduleEventInput> {
  if (input.tipo !== 'consulta' || input.pacienteId || !input.pacientePreCadastro) {
    return input;
  }
  const patient = await createOrLinkAgendaPreRegistration(client, auth, input.pacientePreCadastro);
  return { ...input, pacienteId: patient.id, pacientePreCadastro: undefined };
}

async function validateReferences(
  client: PoolClient,
  auth: AuthContext,
  input: ScheduleEventInput,
): Promise<{ patientName: string | null; patientWhatsapp: string | null }> {
  let patientName: string | null = null;
  let patientWhatsapp: string | null = null;

  if (input.profissionalId) {
    const professional = await client.query(
      `select 1 from odonto.profissionais where id = $1 and empresa_id = $2 and status = 'ativo' limit 1`,
      [input.profissionalId, auth.empresaId],
    );
    if (!professional.rowCount) {
      throw notFound('Profissional ativo nao encontrado.');
    }
  }

  if (input.pacienteId) {
    const patient = await client.query<{ nome: string; celular: string | null }>(
      `select pac.nome, pct.celular
         from odonto.pacientes pac
         left join odonto.paciente_contatos pct on pct.paciente_id = pac.id
        where pac.id = $1 and pac.empresa_id = $2 and pac.status = 'ativo'
        limit 1`,
      [input.pacienteId, auth.empresaId],
    );
    if (!patient.rowCount) {
      throw notFound('Paciente ativo nao encontrado.');
    }
    patientName = patient.rows[0].nome;
    patientWhatsapp = patient.rows[0].celular;
  }

  if (input.tipo === 'consulta') {
    const whatsappDigits = patientWhatsapp?.replace(/\D/g, '') ?? '';
    if (whatsappDigits.length < 8 || whatsappDigits.length > 15) {
      throw badRequest('O paciente precisa ter um WhatsApp valido para gerar o orcamento da consulta.');
    }
  }

  return { patientName, patientWhatsapp };
}

function notificationSettings(input: ScheduleEventInput) {
  const preference = input.lembreteEnvio?.toLowerCase() ?? 'ambos';
  const app = ['ambos', 'aplicativo_whatsapp', 'aplicativo'].includes(preference);
  const whatsapp = ['ambos', 'aplicativo_whatsapp', 'whatsapp'].includes(preference);
  return { app, whatsapp, enabled: input.tipo === 'consulta' && (app || whatsapp) };
}

interface ExistingPeriod {
  id: string;
  inicio_em: string;
  fim_em: string;
  dia_inteiro: boolean;
  profissional_id: string | null;
  paciente_id: string | null;
  tipo: string;
}

async function resolveEventPeriod(
  client: PoolClient,
  auth: AuthContext,
  input: ScheduleEventInput,
  existing?: ExistingPeriod,
): Promise<{ start: Date; end: Date }> {
  const start = new Date(input.inicioEm);
  let end = new Date(input.fimEm);
  if (input.diaInteiro) {
    end = new Date(start.getTime() + 24 * 60 * 60_000);
  } else if (input.tipo === 'consulta' && input.procedimentos.length) {
    const quantities = new Map<string, number>();
    for (const item of input.procedimentos) {
      quantities.set(item.catalogoProcedimentoId, (quantities.get(item.catalogoProcedimentoId) ?? 0) + item.quantidade);
    }
    const ids = [...quantities.keys()];
    const catalog = await client.query<{ id: string; duracao_minutos: number }>(
      `select id, duracao_minutos from odonto.catalogo_procedimentos
        where empresa_id = $1 and id = any($2::uuid[])`,
      [auth.empresaId, ids],
    );
    if (catalog.rows.length !== ids.length) {
      throw notFound('Um dos procedimentos selecionados nao foi encontrado.');
    }
    const duration = catalog.rows.reduce(
      (total, procedure) => total + procedure.duracao_minutos * (quantities.get(procedure.id) ?? 1),
      0,
    );
    end = new Date(start.getTime() + duration * 60_000);
  }
  const unchanged = existing && Date.parse(existing.inicio_em) === +start && Date.parse(existing.fim_em) === +end
    && existing.dia_inteiro === input.diaInteiro && existing.tipo === input.tipo
    && existing.profissional_id === (input.profissionalId ?? null) && existing.paciente_id === (input.pacienteId ?? null);
  if (unchanged && +start < Date.now()) return { start, end };
  assertBookablePeriod(start, end, input.diaInteiro);
  if (input.profissionalId) {
    await validateProfessionalSlot(client, auth, {
      profissionalId: input.profissionalId,
      inicioEm: start,
      fimEm: end,
      diaInteiro: input.diaInteiro,
      ignorarEventoId: existing?.id,
    });
  }
  return { start, end };
}

async function replaceProcedures(
  client: PoolClient,
  auth: AuthContext,
  eventId: string,
  procedures: ScheduleEventInput['procedimentos'],
): Promise<void> {
  await syncScheduledItems(client,auth,eventId,procedures);
}

async function syncConsultationQuote(
  client: PoolClient,
  auth: AuthContext,
  eventId: string,
  input: Pick<ScheduleEventInput, 'pacienteId'|'profissionalId'|'observacoesProcedimentos'|'procedimentos'|'inicioEm'>,
  patientName: string,
  patientWhatsapp: string,
): Promise<string> {
  const eventResult = await client.query<{ orcamento_id: string | null }>(
    `select orcamento_id
       from odonto.agenda_eventos
      where id = $1 and empresa_id = $2
      limit 1 for update`,
    [eventId, auth.empresaId],
  );
  const linkedQuoteId = eventResult.rows[0]?.orcamento_id ?? null;
  let quoteId = linkedQuoteId;

  if (quoteId) {
    const updated = await client.query(
      `update odonto.orcamentos
          set paciente_id = $3, profissional_id = $4, nome_contato = $5, whatsapp = $6,
              status = case when status in ('em_execucao', 'concluido') then status else 'aprovado' end,
              observacoes = case when origem='consulta' then $7 else observacoes end,
              aprovado_em = coalesce(aprovado_em, now()), updated_by = $8
        where id = $1 and empresa_id = $2`,
      [quoteId, auth.empresaId, input.pacienteId, input.profissionalId, patientName,
        patientWhatsapp, optionalText(input.observacoesProcedimentos), auth.usuarioId],
    );
    if (!updated.rowCount) {
      quoteId = null;
    }
  }

  if (!quoteId) {
    const created = await client.query<{ id: string }>(
      `insert into odonto.orcamentos (
         empresa_id, paciente_id, profissional_id, nome_contato, whatsapp, origem, status,
         desconto_valor, observacoes, aprovado_em, created_by, updated_by
       ) values ($1, $2, $3, $4, $5, 'consulta', 'aprovado', 0, $6, now(), $7, $7)
       returning id`,
      [auth.empresaId, input.pacienteId, input.profissionalId, patientName, patientWhatsapp,
        optionalText(input.observacoesProcedimentos), auth.usuarioId],
    );
    quoteId = created.rows[0].id;
    await client.query(
      `update odonto.agenda_eventos set orcamento_id = $3
        where id = $1 and empresa_id = $2`,
      [eventId, auth.empresaId, quoteId],
    );
  }

  await syncQuoteFromSchedule(client,auth,eventId,quoteId,input.pacienteId ?? null,input.procedimentos);
  await syncUnpaidQuoteTitle(client, auth, quoteId, input.inicioEm.slice(0, 10), 'agenda');

  return quoteId;
}

export async function defineProcedureAtStart(
  client: PoolClient, auth: AuthContext, id: string,
  selection?: { catalogoProcedimentoId: string; dentes: ScheduleEventInput['procedimentos'][number]['dentes'] },
) {
  const existing = await client.query(`select 1 from odonto.agenda_evento_procedimentos
    where empresa_id=$1 and agenda_evento_id=$2 and status not in ('cancelado','suspenso')`, [auth.empresaId,id]);
  if (existing.rowCount) {
    if (selection) throw conflict('A consulta ja tem procedimento. Atualize sua agenda.');
    return;
  }
  if (!selection) throw badRequest('Selecione o procedimento antes de iniciar o atendimento.');
  const { rows: [procedure] } = await client.query<{ forma_cobranca: string }>(`select forma_cobranca
    from odonto.catalogo_procedimentos where id=$1 and empresa_id=$2 and ativo for share`, [selection.catalogoProcedimentoId,auth.empresaId]);
  if (!procedure) throw notFound('Procedimento ativo nao encontrado.');
  const { rows: [event] } = await client.query<{
    paciente_id:string; profissional_id:string; inicio_em:Date; observacoes_procedimentos:string;
    orcamento_id:string|null; nome:string; celular:string|null;
  }>(`select a.paciente_id,a.profissional_id,a.inicio_em,a.observacoes_procedimentos,a.orcamento_id,p.nome,c.celular
    from odonto.agenda_eventos a join odonto.pacientes p on p.id=a.paciente_id and p.empresa_id=a.empresa_id
    left join odonto.paciente_contatos c on c.paciente_id=p.id
    where a.id=$1 and a.empresa_id=$2 and a.tipo='consulta'`, [id,auth.empresaId]);
  if (!event) throw notFound('Consulta com paciente nao encontrada.');
  if (event.orcamento_id) await assertQuoteCompositionEditable(client,auth,event.orcamento_id);
  const procedimentos = [{ ...selection, quantidade:procedure.forma_cobranca === 'POR_DENTE' ? selection.dentes.length : 1 }];
  await replaceProcedures(client,auth,id,procedimentos);
  await syncConsultationQuote(client,auth,id,{
    pacienteId:event.paciente_id, profissionalId:event.profissional_id,
    inicioEm:event.inicio_em.toISOString(), observacoesProcedimentos:event.observacoes_procedimentos, procedimentos,
  },event.nome,event.celular ?? '');
}

async function createPendingOrthodonticReturnAlert(
  client: PoolClient,
  auth: AuthContext,
  sourceEventId: string,
): Promise<void> {
  await client.query(
    `insert into odonto.alertas_retorno (
       empresa_id, paciente_id, profissional_id, motivo, retornar_em, observacoes, created_by, updated_by
     )
     select ae.empresa_id, ae.paciente_id, ae.profissional_id,
            'Retorno ortodontico automatico',
            ((ae.inicio_em at time zone 'America/Sao_Paulo')::date + 30),
            'Nao foi possivel reservar automaticamente. Verifique o procedimento de manutencao e a disponibilidade do profissional.',
            $3, $3
       from odonto.agenda_eventos ae
      where ae.id = $1 and ae.empresa_id = $2 and ae.paciente_id is not null
        and exists (
          select 1 from odonto.agenda_evento_procedimentos aep
          join odonto.catalogo_procedimentos cp
            on cp.id = aep.catalogo_procedimento_id and cp.empresa_id = aep.empresa_id
          where aep.empresa_id = ae.empresa_id and aep.agenda_evento_id = ae.id
            and aep.status::text not in ('cancelado', 'suspenso')
            and cp.tipo_evento_ortodontico in ('INSTALACAO', 'MANUTENCAO')
        )
        and not exists (
          select 1 from odonto.agenda_eventos next_event
           where next_event.empresa_id = ae.empresa_id
             and next_event.origem_evento_id = ae.id
             and next_event.retorno_ortodontico = true
        )
        and not exists (
          select 1 from odonto.alertas_retorno alert
           where alert.empresa_id = ae.empresa_id and alert.paciente_id = ae.paciente_id
             and alert.motivo = 'Retorno ortodontico automatico'
             and alert.retornar_em = ((ae.inicio_em at time zone 'America/Sao_Paulo')::date + 30)
             and alert.status in ('pendente', 'agendado')
        )`,
    [sourceEventId, auth.empresaId, auth.usuarioId],
  );
}

async function scheduleAutomaticOrthodonticReturn(
  client: PoolClient,
  auth: AuthContext,
  sourceEventId: string,
): Promise<void> {
  const plan = await resolveAutomaticOrthodonticReturn(client, auth, sourceEventId);
  if (!plan) {
    await createPendingOrthodonticReturnAlert(client, auth, sourceEventId);
    return;
  }

  await client.query('savepoint automatic_orthodontic_return');
  try {
    const result = await client.query<{ id: string }>(
      `insert into odonto.agenda_eventos (
         empresa_id, profissional_id, paciente_id, tipo, titulo, categoria, observacoes,
         inicio_em, fim_em, dia_inteiro, primeira_consulta, confirmacao_envio, lembrete_envio,
         lembrete_duas_horas_habilitado, notificar_aplicativo, notificar_whatsapp,
         retorno_ortodontico, origem_evento_id, created_by, updated_by
       ) values (
         $1, $2, $3, 'consulta', $4, 'Ortodontia', $5,
         $6, $7, false, false, 'portal_paciente', 'aplicativo_whatsapp',
         true, true, true, true, $8, $9, $9
       ) returning id`,
      [
        auth.empresaId,
        plan.professionalId,
        plan.patientId,
        plan.patientName,
        'Retorno ortodontico gerado automaticamente para 30 dias apos a ultima visita.',
        plan.start.toISOString(),
        plan.end.toISOString(),
        sourceEventId,
        auth.usuarioId,
      ],
    );
    const eventId = result.rows[0].id;
    const input: ScheduleEventInput = {
      tipo: 'consulta',
      profissionalId: plan.professionalId,
      pacienteId: plan.patientId,
      categoria: 'Ortodontia',
      observacoes: 'Retorno ortodontico automatico.',
      observacoesProcedimentos: undefined,
      inicioEm: plan.start.toISOString(),
      fimEm: plan.end.toISOString(),
      diaInteiro: false,
      primeiraConsulta: false,
      confirmacaoEnvio: 'portal_paciente',
      lembreteEnvio: 'aplicativo_whatsapp',
      motivoRemarcacao: undefined,
      procedimentos: [{ catalogoProcedimentoId: plan.procedureId, quantidade: 1, dentes: [] }],
    };
    await replaceProcedures(client, auth, eventId, input.procedimentos);
    const whatsappDigits = plan.patientWhatsapp?.replace(/\D/g, '') ?? '';
    if (whatsappDigits.length >= 8 && whatsappDigits.length <= 15) {
      await syncConsultationQuote(client, auth, eventId, input, plan.patientName, plan.patientWhatsapp!);
    }
    await client.query(
      `insert into odonto.agenda_evento_status_historico (
         empresa_id, agenda_evento_id, status_anterior, status_novo, justificativa, created_by
       ) values ($1, $2, null, 'agendado', 'Retorno ortodontico automatico', $3)`,
      [auth.empresaId, eventId, auth.usuarioId],
    );
    await client.query(
      `insert into odonto.alertas_retorno (
         empresa_id, paciente_id, profissional_id, agenda_evento_id, motivo, retornar_em,
         observacoes, status, created_by, updated_by
       ) values (
         $1, $2, $3, $4, 'Retorno ortodontico automatico',
         ($5::timestamptz at time zone 'America/Sao_Paulo')::date,
         'Horario reservado automaticamente; aguarda confirmacao do paciente.',
         'agendado', $6, $6
       )`,
      [auth.empresaId, plan.patientId, plan.professionalId, eventId, plan.start.toISOString(), auth.usuarioId],
    );
    await client.query('release savepoint automatic_orthodontic_return');
  } catch (error: unknown) {
    await client.query('rollback to savepoint automatic_orthodontic_return');
    await createPendingOrthodonticReturnAlert(client, auth, sourceEventId);
    if (!['23P01', '23505'].includes((error as { code?: string }).code ?? '')) {
      console.error('automatic orthodontic return failed', error);
    }
  }
}

function mapEvent(row: EventRow, auth: AuthContext, canRegisterReceipt: boolean) {
  const canViewClinical = ['portal_admin', 'gestor', 'dentista'].includes(auth.perfil);
  const canViewFinance = canRegisterReceipt || ['portal_admin', 'gestor'].includes(auth.perfil);
  const alertLabels = canViewClinical
    ? row.anamnese_alertas.map((code) => anamnesisAlertLabels[code]).filter(Boolean)
    : [];
  const anamnesisStatus = !row.anamnese_atualizada_em
    ? 'nao_cadastrada'
    : alertLabels.length
      ? 'com_alertas'
      : 'cadastrada';
  const quoteTotal = row.orcamento_valor == null ? null : Number(row.orcamento_valor);
  const quoteBalance = row.orcamento_saldo == null ? null : Number(row.orcamento_saldo);
  const quotePaid = quoteTotal == null || quoteBalance == null ? null : Math.max(quoteTotal - quoteBalance, 0);
  return {
    id: row.id,
    tipo: row.tipo,
    pacienteConfirmouEm: row.paciente_confirmou_em,
    profissionalConfirmouEm: row.profissional_confirmou_em,
    atrasoProfissionalMinutos: row.profissional_atraso_minutos,
    solicitacaoTrocaEm: row.solicitacao_troca_em,
    ausenciaProfissional: row.ausencia_profissional,
    propostaHorario: row.proposta,
    profissionalId: row.profissional_id,
    profissionalNome: row.profissional_nome,
    profissionalCor: row.profissional_cor,
    pacienteId: row.paciente_id,
    pacienteNome: row.paciente_nome,
    pacienteCelular: row.paciente_celular,
    pacienteEmail: row.paciente_email,
    titulo: row.titulo,
    categoria: row.categoria,
    observacoes: row.observacoes,
    observacoesProcedimentos: row.observacoes_procedimentos,
    observacoesProcedimentosAtualizadasEm: row.observacoes_procedimentos_updated_at,
    observacoesProcedimentosResponsavel: row.observacoes_procedimentos_responsavel,
    inicioEm: row.inicio_em,
    fimEm: row.fim_em,
    diaInteiro: row.dia_inteiro,
    primeiraConsulta: row.primeira_consulta,
    status: row.status,
    confirmacaoEnvio: row.confirmacao_envio,
    lembreteEnvio: row.lembrete_envio,
    procedimentos: row.procedimentos.map((procedure) => ({
      id:procedure.id, extracao:procedure.extracao, emiteContrato:procedure.emiteContrato, formaCobranca:procedure.formaCobranca, dentes:procedure.dentes,
      catalogoProcedimentoId: procedure.catalogoProcedimentoId,
      descricao: procedure.descricao,
      cortesia: procedure.cortesia,
      cortesiaJustificativa: procedure.cortesiaJustificativa,
      valor: procedure.valor == null ? null : Number(procedure.valor),
      quantidade: procedure.quantidade,
      duracaoMinutos: procedure.duracaoMinutos,
      status: procedure.status,
    })),
    orcamentoId: row.orcamento_id,
    bloqueadoPorRecebimento: row.bloqueado_por_recebimento,
    orcamentoNumero: row.orcamento_numero,
    orcamentoValor: canViewFinance ? quoteTotal : null,
    orcamentoPago: canViewFinance ? quotePaid : null,
    orcamentoSaldo: canViewFinance ? quoteBalance : null,
    orcamentoSituacaoFinanceira: !canViewFinance || quoteTotal == null ? null : quoteBalance === 0 ? 'pago' : quotePaid && quotePaid > 0 ? 'parcialmente_pago' : 'pendente',
    tituloFinanceiroId: canViewFinance ? row.titulo_financeiro_id : null,
    proximaParcela: canViewFinance ? row.proxima_parcela : null,
    proximaParcelaTotal: canViewFinance ? row.proxima_parcela_total : null,
    proximaParcelaSaldo: canViewFinance && row.proxima_parcela_saldo != null ? Number(row.proxima_parcela_saldo) : null,
    proximaParcelaBancoId: canViewFinance ? row.proxima_parcela_banco_id : null,
    boletoParcelado: canViewFinance && row.boleto_parcelado,
    proximoVencimento: canViewFinance ? row.proximo_vencimento : null,
    podeVisualizarFinanceiro: canViewFinance,
    podeReceber: canRegisterReceipt && row.tipo === 'consulta' && row.status !== 'cancelado'
      && !['cancelado','expirado','nao_aprovado','recusado'].includes(row.orcamento_status ?? '')
      && Boolean(row.orcamento_id && row.paciente_id) && Number(quoteBalance ?? 0) > 0,
    alertaAnamnese: canViewClinical && alertLabels.length > 0,
    anamneseSituacao: anamnesisStatus,
    anamneseAtualizadaEm: row.anamnese_atualizada_em,
    anamneseAlertas: alertLabels,
    podeVisualizarAnamnese: canViewClinical,
    confirmadoEm: row.confirmado_em,
    inicioAtendimentoEm: row.inicio_atendimento_em,
    fimAtendimentoEm: row.fim_atendimento_em,
    justificativaStatus: row.justificativa_status,
    historicoStatus: row.historico_status,
  };
}

function mapAlert(row: AlertRow) {
  return {
    id: row.id,
    pacienteId: row.paciente_id,
    pacienteNome: row.paciente_nome,
    pacienteCelular: row.paciente_celular,
    profissionalId: row.profissional_id,
    profissionalNome: row.profissional_nome,
    motivo: row.motivo,
    retornarEm: row.retornar_em,
    observacoes: row.observacoes,
    status: row.status,
    agendaEventoId: row.agenda_evento_id,
  };
}

const eventSelect = `
  select
    ae.*,
    proposed.proposta,
    quote.status::text as orcamento_status,
    p.nome as profissional_nome,
    p.cor_agenda as profissional_cor,
    pac.nome as paciente_nome,
    pc.celular as paciente_celular,
    pc.email as paciente_email,
    coalesce(procedure_list.procedimentos, '[]'::json) as procedimentos,
    upper(substr(ae.orcamento_id::text, 1, 8)) as orcamento_numero,
    coalesce(quote_payments.has_receipt, false) as bloqueado_por_recebimento,
    (quote_values.total + coalesce(boleto.juros,0))::text as orcamento_valor,
    greatest(coalesce(quote_values.total, 0) + coalesce(boleto.juros,0) - coalesce(quote_payments.paid, 0), 0)::text as orcamento_saldo,
    coalesce(boleto.ativo,false) as boleto_parcelado,
    boleto.saldo::text as proxima_parcela_saldo,
    boleto.banco_id as proxima_parcela_banco_id,
    quote_payments.titulo_id as titulo_financeiro_id,
    quote_payments.numero_parcela as proxima_parcela,
    quote_payments.total_parcelas as proxima_parcela_total,
    quote_payments.vencimento::text as proximo_vencimento,
    coalesce(cardinality(anamnesis.alertas), 0) > 0 as alerta_anamnese,
    anamnesis.preenchida_em as anamnese_atualizada_em,
    coalesce(anamnesis.alertas, array[]::varchar[]) as anamnese_alertas,
    notes_user.nome as observacoes_procedimentos_responsavel,
    coalesce(status_history.items, '[]'::json) as historico_status
  from odonto.agenda_eventos ae
  left join lateral (${pendingProposalSql}) proposed on true
  left join odonto.profissionais p on p.id = ae.profissional_id and p.empresa_id = ae.empresa_id
  left join odonto.pacientes pac on pac.id = ae.paciente_id and pac.empresa_id = ae.empresa_id
  left join odonto.paciente_contatos pc on pc.paciente_id = pac.id
  left join odonto.orcamentos quote on quote.id = ae.orcamento_id and quote.empresa_id = ae.empresa_id
  left join odonto.usuarios notes_user on notes_user.id = ae.observacoes_procedimentos_updated_by
  left join lateral (
    select latest.preenchida_em,
           coalesce(array_agg(answer.pergunta_codigo order by answer.pergunta_codigo)
             filter (where answer.resposta = 'sim'), array[]::varchar[]) as alertas
      from (
        select pa.id, pa.preenchida_em
          from odonto.paciente_anamneses pa
         where pa.empresa_id = ae.empresa_id and pa.paciente_id = ae.paciente_id
         order by pa.versao desc
         limit 1
      ) latest
      left join odonto.paciente_anamnese_respostas answer
        on answer.anamnese_id = latest.id and answer.empresa_id = ae.empresa_id
     group by latest.id, latest.preenchida_em
  ) anamnesis on true
  left join lateral (
    select json_agg(json_build_object(
      'id', aep.id, 'extracao', aep.extracao, 'formaCobranca', aep.forma_cobranca,
      'emiteContrato', coalesce(cp.emite_contrato,false),
      'dentes', coalesce((select json_agg(json_build_object('numero',d.numero_dente,'denticao',d.tipo_denticao) order by d.numero_dente) from odonto.procedimento_dentes d where d.agenda_item_id=aep.id and d.empresa_id=aep.empresa_id),'[]'::json),
      'catalogoProcedimentoId', aep.catalogo_procedimento_id,
      'descricao', aep.descricao,
      'cortesia', coalesce(oi.cortesia, false),
      'cortesiaJustificativa', oi.cortesia_justificativa,
      'valor', aep.valor,
      'quantidade', aep.quantidade,
      'duracaoMinutos', aep.duracao_minutos,
      'status', aep.status::text
    ) order by aep.descricao) as procedimentos
      from odonto.agenda_evento_procedimentos aep
      left join odonto.catalogo_procedimentos cp on cp.id=aep.catalogo_procedimento_id and cp.empresa_id=aep.empresa_id
      left join odonto.orcamento_itens oi on oi.id=aep.orcamento_item_id and oi.empresa_id=aep.empresa_id
     where aep.agenda_evento_id = ae.id and aep.empresa_id = ae.empresa_id
  ) procedure_list on true
  left join lateral (
    select greatest(coalesce(sum(oi.valor_total), 0)
      - coalesce(sum(oi.valor_total) filter (where oi.cortesia), 0)
      - coalesce(sum(oi.desconto_valor) filter (where not oi.cortesia), 0)
      - coalesce(quote.desconto_valor, 0), 0) as total
      from odonto.orcamento_itens oi where oi.orcamento_id = quote.id
  ) quote_values on true
  left join lateral (
    select bool_or(true) as ativo, sum(f.boleto_juros) as juros,
           (array_agg(greatest(f.valor-coalesce(p.pago,0),0) order by f.vencimento, f.numero_parcela)
             filter (where f.status <> 'pago'))[1] as saldo,
           (array_agg(f.boleto_banco_id order by f.vencimento, f.numero_parcela)
             filter (where f.status <> 'pago'))[1] as banco_id
      from odonto.paciente_financeiro_lancamentos f
      left join lateral (
        select sum(pg.valor+pg.desconto-pg.acrescimo) as pago from odonto.paciente_financeiro_pagamentos pg
          where pg.empresa_id=f.empresa_id and pg.lancamento_id=f.id and pg.estornado_em is null
      ) p on true
      where f.empresa_id=ae.empresa_id and f.orcamento_id=ae.orcamento_id
        and f.boleto_operacao_id is not null and f.status<>'cancelado'
  ) boleto on true
  left join lateral (
    select coalesce(sum(pg.valor + pg.desconto - pg.acrescimo) filter (where pg.estornado_em is null), 0) as paid,
           bool_or(pg.estornado_em is null and pg.valor > 0) as has_receipt,
           pending.id as titulo_id, pending.numero_parcela, pending.total_parcelas, pending.vencimento
      from odonto.paciente_financeiro_lancamentos fl
      left join odonto.paciente_financeiro_pagamentos pg on pg.lancamento_id = fl.id and pg.empresa_id = fl.empresa_id
      left join lateral (select x.id, x.numero_parcela, x.total_parcelas, x.vencimento
        from odonto.paciente_financeiro_lancamentos x where x.empresa_id = ae.empresa_id
          and x.orcamento_id = ae.orcamento_id and x.status in ('pendente','parcialmente_pago','vencido')
        order by x.vencimento, x.numero_parcela limit 1) pending on true
     where fl.empresa_id = ae.empresa_id and fl.orcamento_id = ae.orcamento_id and fl.status <> 'cancelado'
     group by pending.id, pending.numero_parcela, pending.total_parcelas, pending.vencimento
  ) quote_payments on true
  left join lateral (
    select json_agg(json_build_object(
      'id', h.id,
      'statusAnterior', h.status_anterior,
      'statusNovo', h.status_novo,
      'justificativa', h.justificativa,
      'responsavelNome', u.nome,
      'alteradoEm', h.created_at
    ) order by h.created_at desc) as items
      from odonto.agenda_evento_status_historico h
      left join odonto.usuarios u on u.id = h.created_by
     where h.empresa_id = ae.empresa_id and h.agenda_evento_id = ae.id
  ) status_history on true
`;

export async function listEvents(auth: AuthContext, input: ScheduleQuery) {
  const result = await query<EventRow>(
    `${eventSelect}
      where ae.empresa_id = $1
        and ($5::text = '' or odonto.search_text(pac.nome) like '%' || odonto.search_text($5) || '%')
        and ae.inicio_em < $3::timestamptz
        and ae.fim_em > $2::timestamptz
        and (
          coalesce(array_length($4::uuid[], 1), 0) = 0
          or ae.profissional_id is null
          or ae.profissional_id = any($4::uuid[])
        )
      order by ae.inicio_em, ae.titulo, ae.id limit 5001
    `,
    [auth.empresaId, input.inicio, input.fim, input.profissionalIds, input.search],
  );
  if(result.rows.length>5000) throw badRequest('Muitos agendamentos. Reduza o periodo ou filtre por paciente/profissional.');
  const canRegisterReceipt = await hasAccessPermission(auth, 'financeiro.recebimentos.registrar');
  return result.rows.map((row) => mapEvent(row, auth, canRegisterReceipt));
}

export async function getEvent(auth: AuthContext, id: string) {
  const result = await query<EventRow>(
    `${eventSelect}
      where ae.id = $1 and ae.empresa_id = $2
      limit 1
    `,
    [id, auth.empresaId],
  );
  if (!result.rowCount) {
    throw notFound('Agendamento nao encontrado.');
  }
  return mapEvent(result.rows[0], auth, await hasAccessPermission(auth, 'financeiro.recebimentos.registrar'));
}

export async function createEvent(auth: AuthContext, input: ScheduleEventInput) {
  if (input.procedimentos.some((item) => item.cortesia) && !(await hasAccessPermission(auth, 'comercial.editar'))) {
    throw forbidden('Seu perfil nao pode conceder cortesia.');
  }
  try {
    const id = await transaction(async (client) => {
      const eventInput = await resolveEventPatient(client, auth, input);
      const { patientName, patientWhatsapp } = await validateReferences(client, auth, eventInput);
      const period = await resolveEventPeriod(client, auth, eventInput);
      const notifications = notificationSettings(eventInput);
      const title = eventInput.tipo === 'consulta' ? patientName! : eventInput.titulo!;
      const result = await client.query<{ id: string }>(
        `
          insert into odonto.agenda_eventos (
            empresa_id, profissional_id, paciente_id, tipo, titulo, categoria, observacoes,
            observacoes_procedimentos, inicio_em, fim_em, dia_inteiro, primeira_consulta, confirmacao_envio,
            lembrete_envio, lembrete_duas_horas_habilitado, notificar_aplicativo,
            notificar_whatsapp, created_by, updated_by, observacoes_procedimentos_updated_at,
            observacoes_procedimentos_updated_by
          ) values (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $18,
            case when $8::text is null then null else now() end,
            case when $8::text is null then null else $18::uuid end
          )
          returning id
        `,
        [
          auth.empresaId, eventInput.profissionalId ?? null, eventInput.pacienteId ?? null, eventInput.tipo,
          title, optionalText(eventInput.categoria), optionalText(eventInput.observacoes), optionalText(eventInput.observacoesProcedimentos),
          period.start.toISOString(), period.end.toISOString(), eventInput.diaInteiro, eventInput.primeiraConsulta, optionalText(eventInput.confirmacaoEnvio),
          optionalText(eventInput.lembreteEnvio), notifications.enabled, notifications.app, notifications.whatsapp,
          auth.usuarioId,
        ],
      );
      await replaceProcedures(client, auth, result.rows[0].id, eventInput.procedimentos);
      if (eventInput.tipo === 'consulta') {
        if (eventInput.procedimentos.length) await syncConsultationQuote(
          client,
          auth,
          result.rows[0].id,
          eventInput,
          patientName!,
          patientWhatsapp!,
        );
        if (eventInput.alertaRetornoId) {
          const linked = await client.query(`update odonto.alertas_retorno
            set status='agendado',agenda_evento_id=$4,updated_by=$5
            where id=$1 and empresa_id=$2 and paciente_id=$3 and status='pendente'`,
          [eventInput.alertaRetornoId, auth.empresaId, eventInput.pacienteId, result.rows[0].id, auth.usuarioId]);
          if (!linked.rowCount) throw conflict('Este alerta nao esta mais pendente para este paciente.');
        }
      }
      await client.query(
        `insert into odonto.agenda_evento_status_historico (
          empresa_id, agenda_evento_id, status_anterior, status_novo, created_by
        ) values ($1, $2, null, 'agendado', $3)`,
        [auth.empresaId, result.rows[0].id, auth.usuarioId],
      );
      if (optionalText(eventInput.observacoesProcedimentos)) {
        await client.query(
          `insert into odonto.audit_logs (empresa_id, usuario_id, entidade, entidade_id, acao, payload)
           values ($1, $2, 'agenda_eventos', $3, 'create_procedure_notes', $4::jsonb)`,
          [auth.empresaId, auth.usuarioId, result.rows[0].id, JSON.stringify({ campo: 'observacoes_procedimentos' })],
        );
      }
      return result.rows[0].id;
    });
    const event = await getEvent(auth, id);
    if (event.tipo === 'consulta') {
      await sendScheduleNotification(id, 'confirmacao_agendamento', auth.usuarioId);
    }
    return event;
  } catch (error: unknown) {
    if ((error as { code?: string }).code === '23P01') {
      throw conflict('O profissional ja possui um agendamento nesse horario.');
    }
    throw error;
  }
}

export async function updateEvent(auth: AuthContext, id: string, input: ScheduleEventInput) {
  try {
    let rescheduled = false;
    let professionalChanged = false;
    await transaction(async (client) => {
      const existing = await client.query<ExistingPeriod & { status: ScheduleStatus; orcamento_id: string | null; observacoes_procedimentos: string | null }>(
        'select id, status::text, inicio_em::text, fim_em::text, dia_inteiro, tipo::text, paciente_id, profissional_id, orcamento_id, observacoes_procedimentos from odonto.agenda_eventos where id = $1 and empresa_id = $2 limit 1 for update',
        [id, auth.empresaId],
      );
      if (!existing.rowCount) {
        throw notFound('Agendamento nao encontrado.');
      }

      const previous = existing.rows[0];
      if (['atendido','concluido'].includes(previous.status)) throw conflict('Este atendimento ja foi concluido e nao pode ser editado.');
      await assertNoQuoteReceipts(client, auth, previous.orcamento_id);
      const eventInput = await resolveEventPatient(client, auth, input);
      const { patientName, patientWhatsapp } = await validateReferences(client, auth, eventInput);
      const period = await resolveEventPeriod(client, auth, eventInput, previous);
      const notifications = notificationSettings(eventInput);
      if (previous.orcamento_id && previous.paciente_id !== (eventInput.pacienteId ?? null)) throw badRequest('Nao e permitido trocar o paciente de uma consulta vinculada a orcamento.');
      const quoteId = previous.orcamento_id;
      if (quoteId) await client.query('select id from odonto.orcamentos where id=$1 and empresa_id=$2 for update', [quoteId, auth.empresaId]);
      const before = quoteId ? await readQuoteComposition(client, auth, quoteId) : [];
      rescheduled = new Date(previous.inicio_em).getTime() !== period.start.getTime()
        || new Date(previous.fim_em).getTime() !== period.end.getTime();
      professionalChanged = previous.profissional_id !== (eventInput.profissionalId ?? null);
      const title = eventInput.tipo === 'consulta' ? patientName! : eventInput.titulo!;
      const procedureNotes = optionalText(eventInput.observacoesProcedimentos);
      const procedureNotesChanged = previous.observacoes_procedimentos !== (procedureNotes ?? null);
      await client.query(
        `
          update odonto.agenda_eventos set
            profissional_id = $3, paciente_id = $4, tipo = $5, titulo = $6, categoria = $7,
            observacoes = $8, observacoes_procedimentos = $9,
            observacoes_procedimentos_updated_at = case when observacoes_procedimentos is distinct from $9::text then now() else observacoes_procedimentos_updated_at end,
            observacoes_procedimentos_updated_by = case when observacoes_procedimentos is distinct from $9::text then $20 else observacoes_procedimentos_updated_by end,
            inicio_em = $10, fim_em = $11, dia_inteiro = $12,
            primeira_consulta = $13, confirmacao_envio = $14, lembrete_envio = $15,
            lembrete_duas_horas_habilitado = $16, notificar_aplicativo = $17,
            notificar_whatsapp = $18,
            lembrete_duas_horas_enviado_em = case when $19 then null else lembrete_duas_horas_enviado_em end,
            lembrete_tres_dias_enviado_em = case when $19 then null else lembrete_tres_dias_enviado_em end,
            updated_by = $20
          where id = $1 and empresa_id = $2
        `,
        [
          id, auth.empresaId, eventInput.profissionalId ?? null, eventInput.pacienteId ?? null, eventInput.tipo,
          title, optionalText(eventInput.categoria), optionalText(eventInput.observacoes), procedureNotes, period.start.toISOString(),
          period.end.toISOString(), eventInput.diaInteiro, eventInput.primeiraConsulta, optionalText(eventInput.confirmacaoEnvio),
          optionalText(eventInput.lembreteEnvio), notifications.enabled, notifications.app, notifications.whatsapp,
          rescheduled, auth.usuarioId,
        ],
      );
      await replaceProcedures(client, auth, id, eventInput.procedimentos);
      if (eventInput.tipo === 'consulta') {
        if (professionalChanged) {
          await noteAppointment(client, auth, id, 'A clinica alterou o profissional do atendimento.');
        }
        if (quoteId || eventInput.procedimentos.length) await syncConsultationQuote(client, auth, id, eventInput, patientName!, patientWhatsapp!);
        if (quoteId) {
          const after = await readQuoteComposition(client, auth, quoteId);
          if (JSON.stringify(before) !== JSON.stringify(after)) {
            const courtesy = (items: typeof before) => items.filter((item) => item.cortesia)
              .map(({ id, cortesia_justificativa }) => ({ id, cortesia_justificativa }));
            if (JSON.stringify(courtesy(before)) !== JSON.stringify(courtesy(after))
                && !(await hasAccessPermission(auth, 'comercial.editar'))) throw forbidden('Seu perfil nao pode alterar cortesias.');
            await assertQuoteCompositionEditable(client, auth, quoteId);
            await client.query(`insert into odonto.audit_logs (empresa_id,usuario_id,entidade,entidade_id,acao,payload)
              values ($1,$2,'orcamento',$3,'composicao_alterada_na_agenda',$4::jsonb)`,
            [auth.empresaId, auth.usuarioId, quoteId, JSON.stringify({ antes: before, depois: after, agendamentoId: id })]);
          }
        }
      } else {
        await client.query(
          'update odonto.agenda_eventos set orcamento_id = null where id = $1 and empresa_id = $2',
          [id, auth.empresaId],
        );
      }
      if (procedureNotesChanged) {
        await client.query(
          `insert into odonto.audit_logs (empresa_id, usuario_id, entidade, entidade_id, acao, payload)
           values ($1, $2, 'agenda_eventos', $3, 'update_procedure_notes', $4::jsonb)`,
          [auth.empresaId, auth.usuarioId, id, JSON.stringify({ campo: 'observacoes_procedimentos' })],
        );
      }
      if (rescheduled) {
        await client.query(
          `insert into odonto.agenda_evento_remarcacoes (
            empresa_id, agenda_evento_id, inicio_anterior, fim_anterior,
            inicio_novo, fim_novo, motivo, created_by
          ) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [auth.empresaId, id, previous.inicio_em, previous.fim_em, period.start.toISOString(),
            period.end.toISOString(), optionalText(eventInput.motivoRemarcacao), auth.usuarioId],
        );
      }
    });
    const event = await getEvent(auth, id);
    if ((rescheduled || professionalChanged) && event.tipo === 'consulta') {
      await sendScheduleNotification(id, 'remarcacao_agendamento', auth.usuarioId);
    }
    return event;
  } catch (error: unknown) {
    if ((error as { code?: string }).code === '23P01') {
      throw conflict('O profissional ja possui um agendamento nesse horario.');
    }
    throw error;
  }
}

export async function transferEvent(auth: AuthContext, id: string, input: {
  profissionalId:string; profissionalAnteriorId:string|null; inicioEm:string; fimEm:string; novoInicioEm?:string;
}) {
  let changed = false;
  try {
    await transaction(async client => {
      const {rows:[event]} = await client.query(`select profissional_id, orcamento_id, tipo, status, dia_inteiro,
        inicio_em::text, fim_em::text, ausencia_profissional from odonto.agenda_eventos
        where empresa_id=$1 and id=$2 for update`, [auth.empresaId,id]);
      if (!event) throw notFound('Agendamento nao encontrado.');
      if (event.ausencia_profissional || !['agendado','confirmado','em_espera','atrasado'].includes(event.status))
        throw conflict('O status atual nao permite transferir este agendamento.');
      if (event.profissional_id!==input.profissionalAnteriorId || +new Date(event.inicio_em)!==+new Date(input.inicioEm)
        || +new Date(event.fim_em)!==+new Date(input.fimEm)) throw conflict('A agenda mudou. Atualize e tente novamente.');
      const start = new Date(input.novoInicioEm ?? event.inicio_em);
      const movedTime = +start !== +new Date(event.inicio_em);
      if (!movedTime && event.profissional_id === input.profissionalId) return;
      const clinicDay = new Intl.DateTimeFormat('sv-SE', { timeZone:'America/Sao_Paulo' });
      if (movedTime && (event.dia_inteiro || clinicDay.format(start) !== clinicDay.format(new Date(event.inicio_em)))) {
        throw badRequest('Solte em outro horario do mesmo dia. Eventos de dia inteiro so podem trocar de profissional.');
      }
      const end = new Date(+start + (+new Date(event.fim_em) - +new Date(event.inicio_em)));
      if (event.orcamento_id) await client.query('select id from odonto.orcamentos where id=$1 and empresa_id=$2 for update',[event.orcamento_id,auth.empresaId]);
      await assertNoQuoteReceipts(client,auth,event.orcamento_id);
      await validateProfessionalSlot(client,auth,{profissionalId:input.profissionalId,inicioEm:start,
        fimEm:end,diaInteiro:event.dia_inteiro,ignorarEventoId:id});
      await client.query(`update odonto.agenda_eventos set profissional_id=$3,updated_by=$4,inicio_em=$5,fim_em=$6,
        lembrete_duas_horas_enviado_em=case when $7 then null else lembrete_duas_horas_enviado_em end,
        lembrete_tres_dias_enviado_em=case when $7 then null else lembrete_tres_dias_enviado_em end
        where empresa_id=$1 and id=$2`, [auth.empresaId,id,input.profissionalId,auth.usuarioId,start,end,movedTime]);
      if (movedTime) await client.query(`insert into odonto.agenda_evento_remarcacoes
        (empresa_id,agenda_evento_id,inicio_anterior,fim_anterior,inicio_novo,fim_novo,created_by)
        values($1,$2,$3,$4,$5,$6,$7)`, [auth.empresaId,id,event.inicio_em,event.fim_em,start,end,auth.usuarioId]);
      await client.query('update odonto.orcamentos set profissional_id=$3,updated_by=$4 where empresa_id=$1 and id=$2',
        [auth.empresaId,event.orcamento_id,input.profissionalId,auth.usuarioId]);
      if (event.profissional_id !== input.profissionalId) {
        await noteAppointment(client,auth,id,'A clinica transferiu o agendamento para outro profissional.');
      }
      await client.query(`insert into odonto.audit_logs(empresa_id,usuario_id,entidade,entidade_id,acao,payload)
        values($1,$2,'agenda_eventos',$3,$4,$5)`, [auth.empresaId,auth.usuarioId,id,
        movedTime ? 'remarcacao_agenda_diaria' : 'transferencia_profissional',
        JSON.stringify({anterior:event.profissional_id,novo:input.profissionalId,inicioAnterior:event.inicio_em,inicioNovo:start})]);
      changed = true;
    });
  } catch(error) {
    if ((error as {code?:string}).code==='23P01') throw conflict('O profissional ja possui um agendamento nesse horario.');
    throw error;
  }
  const event = await getEvent(auth,id);
  if (changed && event.tipo==='consulta') await sendScheduleNotification(id,'remarcacao_agendamento',auth.usuarioId);
  return event;
}

export async function updateEventStatus(
  auth: AuthContext,
  id: string,
  input: ScheduleEventStatusInput,
): Promise<void> {
  await transaction((client) => updateEventStatusInTransaction(client, auth, id, input));
}

export async function updateEventStatusInTransaction(
  client: PoolClient, auth: AuthContext, id: string, input: ScheduleEventStatusInput, channel?: 'portal_profissional',
): Promise<void> {
    const currentResult = await client.query<{ status: ScheduleStatus; orcamento_id: string | null }>(
      'select status::text, orcamento_id from odonto.agenda_eventos where id = $1 and empresa_id = $2 for update',
      [id, auth.empresaId],
    );
    const current = currentResult.rows[0]?.status;
    if (!current) {
      throw notFound('Agendamento nao encontrado.');
    }
    if (current === input.status) {
      return;
    }
    const allowed = scheduleStatusTransitions[current] ?? [];
    if (!allowed.includes(input.status)) {
      throw conflict(`Transicao de ${current} para ${input.status} nao permitida.`);
    }
    if (input.status === 'em_atendimento') {
      const pending = await client.query(`select 1 from odonto.agenda_eventos a
        where a.id=$1 and a.empresa_id=$2 and a.tipo='consulta'
          and not exists (select 1 from odonto.agenda_evento_procedimentos p where p.agenda_evento_id=a.id
            and p.empresa_id=a.empresa_id and p.status not in ('cancelado','suspenso'))`, [id,auth.empresaId]);
      if (pending.rowCount) throw conflict('O profissional precisa definir o procedimento no portal antes de iniciar a consulta.');
    }
    if (input.status === 'cancelado' || input.status === 'faltou') {
      await assertNoQuoteReceipts(client, auth, currentResult.rows[0].orcamento_id);
    }
    if (['atendido','concluido'].includes(input.status)) {
      const quoteId = currentResult.rows[0].orcamento_id;
      if (quoteId) await client.query('select id from odonto.orcamentos where id=$1 and empresa_id=$2 for update', [quoteId, auth.empresaId]);
      await completeExtractions(client,auth,id,input.extracoes);
    }
    await client.query(
      `update odonto.agenda_eventos set
         status = $3::odonto.agenda_evento_status,
         confirmado_em = case when $3::text = 'confirmado' then now() else confirmado_em end,
         inicio_atendimento_em = case when $3::text = 'em_atendimento' then now() else inicio_atendimento_em end,
         fim_atendimento_em = case when $3::text in ('atendido', 'concluido') then now() else fim_atendimento_em end,
         justificativa_status = $4,
         updated_by = $5
       where id = $1 and empresa_id = $2`,
      [id, auth.empresaId, input.status, optionalText(input.justificativa), auth.usuarioId],
    );
    await client.query(
      `insert into odonto.agenda_evento_status_historico (
        empresa_id, agenda_evento_id, status_anterior, status_novo, justificativa, created_by
      ) values ($1, $2, $3, $4, $5, $6)`,
      [auth.empresaId, id, current, input.status, channel === 'portal_profissional'
        ? 'Situacao atualizada pelo profissional via app.' : optionalText(input.justificativa), auth.usuarioId],
    );
    if (['atendido', 'concluido'].includes(input.status)) {
      await recordAppointmentCompletion(client, auth, id, current, input.status);
    }
}

async function recordAppointmentCompletion(
  client: PoolClient, auth: AuthContext, id: string, previous: ScheduleStatus, status: ScheduleStatus, paymentId?: string,
) {
  await client.query(
    `insert into odonto.audit_logs (empresa_id,usuario_id,entidade,entidade_id,acao,payload)
     values ($1,$2,'agenda_eventos',$3,'conclusao_procedimento',$4::jsonb)`,
    [auth.empresaId, auth.usuarioId, id, JSON.stringify({ statusAnterior: previous, statusNovo: status,
      ...(paymentId ? { origem: 'recebimento', recebimentoId: paymentId } : {}) })],
  );
  await scheduleAutomaticOrthodonticReturn(client, auth, id);
}

export async function completeAppointmentFromReceipt(
  client: PoolClient, auth: AuthContext, eventId: string, current: ScheduleStatus, paymentId: string, receivedAt?: string | null,
) {
  if (!['agendado', 'confirmado', 'em_espera', 'atrasado', 'em_atendimento'].includes(current)) return false;
  const updated = await client.query(`update odonto.agenda_eventos ae
    set status='atendido', fim_atendimento_em=now(), justificativa_status=null, updated_by=$3
    where ae.id=$1 and ae.empresa_id=$2
      and (ae.inicio_em at time zone 'America/Sao_Paulo')::date <=
          (least(coalesce($4::timestamptz, now()), now()) at time zone 'America/Sao_Paulo')::date
      and not exists (select 1 from odonto.agenda_evento_procedimentos ap
        where ap.empresa_id=ae.empresa_id and ap.agenda_evento_id=ae.id
          and ap.extracao and ap.status not in ('cancelado','suspenso'))`,
  [eventId, auth.empresaId, auth.usuarioId, receivedAt ?? null]);
  if (!updated.rowCount) return false;
  await client.query(`insert into odonto.agenda_evento_status_historico
    (empresa_id, agenda_evento_id, status_anterior, status_novo, justificativa, created_by)
    values ($1,$2,$3,'atendido','Atendimento concluido automaticamente apos recebimento.',$4)`,
  [auth.empresaId, eventId, current, auth.usuarioId]);
  await recordAppointmentCompletion(client, auth, eventId, current, 'atendido', paymentId);
  return true;
}

export async function listReturnAlerts(auth: AuthContext, input: ReturnAlertQuery) {
  const result = await query<AlertRow>(
    `
      select ar.id, ar.paciente_id, ar.profissional_id, ar.motivo,
             ar.retornar_em::text as retornar_em, ar.observacoes,
             ar.status::text as status, ar.agenda_evento_id,
             pac.nome as paciente_nome, p.nome as profissional_nome, pc.celular as paciente_celular
        from odonto.alertas_retorno ar
        join odonto.pacientes pac on pac.id = ar.paciente_id and pac.empresa_id = ar.empresa_id
        left join odonto.paciente_contatos pc on pc.paciente_id=pac.id
        left join odonto.profissionais p on p.id = ar.profissional_id and p.empresa_id = ar.empresa_id
       where ar.empresa_id = $1 and ar.status = $2
         and ($3::date is null or ar.retornar_em <= $3::date)
       order by ar.retornar_em, pac.nome
       limit 100
    `,
    [auth.empresaId, input.status, input.ate ?? null],
  );
  return result.rows.map(mapAlert);
}

export async function createReturnAlert(auth: AuthContext, input: ReturnAlertInput) {
  const alertId = await transaction(async (client) => {
    const patient = await client.query(
      `select 1 from odonto.pacientes where id = $1 and empresa_id = $2 and status = 'ativo' limit 1`,
      [input.pacienteId, auth.empresaId],
    );
    if (!patient.rowCount) {
      throw notFound('Paciente ativo nao encontrado.');
    }

    if (input.profissionalId) {
      const professional = await client.query(
        `select 1 from odonto.profissionais where id = $1 and empresa_id = $2 and status = 'ativo' limit 1`,
        [input.profissionalId, auth.empresaId],
      );
      if (!professional.rowCount) {
        throw notFound('Profissional ativo nao encontrado.');
      }
    }

    const result = await client.query<{ id: string }>(
      `
        insert into odonto.alertas_retorno (
          empresa_id, paciente_id, profissional_id, motivo, retornar_em, observacoes, created_by, updated_by
        ) values ($1, $2, $3, $4, $5, $6, $7, $7)
        returning id
      `,
      [
        auth.empresaId, input.pacienteId, input.profissionalId ?? null, input.motivo,
        input.retornarEm, optionalText(input.observacoes), auth.usuarioId,
      ],
    );
    return result.rows[0].id;
  });

  const result = await query<AlertRow>(
    `
      select ar.id, ar.paciente_id, ar.profissional_id, ar.motivo,
             ar.retornar_em::text as retornar_em, ar.observacoes,
             ar.status::text as status, ar.agenda_evento_id,
             pac.nome as paciente_nome, p.nome as profissional_nome, pc.celular as paciente_celular
        from odonto.alertas_retorno ar
        join odonto.pacientes pac on pac.id = ar.paciente_id and pac.empresa_id = ar.empresa_id
        left join odonto.paciente_contatos pc on pc.paciente_id=pac.id
        left join odonto.profissionais p on p.id = ar.profissional_id and p.empresa_id = ar.empresa_id
       where ar.id = $1 and ar.empresa_id = $2
       limit 1
    `,
    [alertId, auth.empresaId],
  );
  return mapAlert(result.rows[0]);
}

export async function updateReturnAlertStatus(
  auth: AuthContext,
  id: string,
  input: ReturnAlertStatusInput,
): Promise<void> {
  await transaction(async (client) => {
    const { rows: [alert] } = await client.query<AlertRow>(
      'select * from odonto.alertas_retorno where id=$1 and empresa_id=$2 for update', [id, auth.empresaId],
    );
    if (!alert) throw notFound('Alerta de retorno nao encontrado.');
    if (alert.status === input.status) return;
    if (['concluido', 'cancelado'].includes(alert.status)) throw conflict('Este alerta ja foi encerrado.');
    const eventId = input.agendaEventoId ?? alert.agenda_evento_id;
    const linked = eventId && (await client.query(
      `select 1 from odonto.agenda_eventos where id=$1 and empresa_id=$2 and paciente_id=$3
        and tipo='consulta' and status not in ('cancelado','faltou')`, [eventId, auth.empresaId, alert.paciente_id],
    )).rowCount;
    if (input.agendaEventoId && !linked) throw badRequest('Agendamento invalido para o paciente do alerta.');
    if (input.status === 'agendado' && !linked) throw badRequest('Vincule um agendamento ao alerta.');
    const closedWithoutBooking = ['concluido', 'cancelado'].includes(input.status) && !linked;
    if (closedWithoutBooking && !input.justificativa) throw badRequest('Justifique o encerramento sem agendamento.');
    await client.query(
      'update odonto.alertas_retorno set status=$3, agenda_evento_id=$4, updated_by=$5 where id=$1 and empresa_id=$2',
      [id, auth.empresaId, input.status, eventId, auth.usuarioId],
    );
    if (closedWithoutBooking) await client.query(
      `insert into odonto.audit_logs (empresa_id, usuario_id, entidade, entidade_id, acao, payload)
       values ($1,$2,'alerta_retorno',$3,'retorno_encerrado_sem_agendamento',$4::jsonb)`,
      [auth.empresaId, auth.usuarioId, id, JSON.stringify({
        pacienteId: alert.paciente_id, motivo: alert.motivo, justificativa: input.justificativa, status: input.status,
      })],
    );
  });
}
