import { Router } from 'express';
import { listPendingAttendance } from './pending-attendance';
import { z } from 'zod';
import { query } from '../../database/pool';
import { asyncHandler } from '../../utils/async-handler';
import { requirePermission } from '../../middlewares/permissions';
import { getAppointmentContracts } from './appointment-contracts';
import { issueContractSignature } from './contract-signatures';
import {
  availabilityQuerySchema,
  eventIdSchema,
  eventStatusSchema,
  returnAlertQuerySchema,
  returnAlertSchema,
  returnAlertStatusSchema,
  scheduleEventSchema,
  scheduleQuerySchema,
} from './schedule.schemas';
import { listProfessionalAvailability, listProfessionalsForInterval } from './availability.service';
import {
  createEvent,
  createReturnAlert,
  getEvent,
  listEvents,
  listReturnAlerts,
  updateEvent,
  transferEvent,
  updateEventStatus,
  updateReturnAlertStatus,
} from './schedule.service';

const router = Router();

router.get('/colunas-dia', asyncHandler(async (req, res) => {
  const { data } = z.object({ data:z.string().date() }).parse(req.query);
  const { rows } = await query(`select profissional_id as "profissionalId",
    hora_inicio::text as inicio, hora_fim::text as fim
    from odonto.profissional_disponibilidades where empresa_id=$1 and ativo
    and dia_semana=extract(dow from $2::date) order by hora_inicio`, [req.auth!.empresaId,data]);
  res.json({ horarios:rows });
}));

router.get('/eventos/:id/contratos', requirePermission('agenda.editar'), requirePermission('menu.pacientes'), asyncHandler(async (req,res) => {
  const {id}=eventIdSchema.parse(req.params);
  res.set('Cache-Control','no-store').json(await getAppointmentContracts(req.auth!,id));
}));

router.post('/eventos/:id/contratos/assinatura', requirePermission('agenda.editar'), requirePermission('menu.pacientes'), asyncHandler(async (req,res) => {
  const { id } = eventIdSchema.parse(req.params);
  const { modeloId } = z.object({ modeloId:z.string().min(1).max(100) }).parse(req.body);
  res.set('Cache-Control','no-store').status(201).json(await issueContractSignature(req.auth!,id,modeloId));
}));

router.get('/eventos/:id/contratos/assinatura/:requestId', requirePermission('agenda.editar'), requirePermission('menu.pacientes'), asyncHandler(async (req,res) => {
  const { id, requestId } = eventIdSchema.extend({ requestId:z.string().uuid() }).parse(req.params);
  const { rows:[record] } = await query(`select case when assinado_em is not null then 'assinado'
    when expira_em<=now() or revogado_em is not null or tentativas>=5 then 'indisponivel'
    else 'aguardando' end as status from odonto.assinaturas_contratos where empresa_id=$1 and agendamento_id=$2 and id=$3`,
    [req.auth!.empresaId,id,requestId]);
  res.set('Cache-Control','no-store');
  if (!record) { res.status(404).json({ message:'Solicitação não encontrada.' }); return; }
  res.json(record);
}));

router.patch('/eventos/:id/profissional', asyncHandler(async (req,res) => {
  const {id} = eventIdSchema.parse(req.params);
  const input = z.object({ profissionalId:z.string().uuid(), profissionalAnteriorId:z.string().uuid().nullable(),
    inicioEm:z.string().datetime({offset:true}), fimEm:z.string().datetime({offset:true}),
    novoInicioEm:z.string().datetime({offset:true}).optional() }).parse(req.body);
  res.json({ evento:await transferEvent(req.auth!,id,input) });
}));

router.get('/ausencias', asyncHandler(async (req, res) => {
  const { data } = z.object({ data: z.string().date() }).parse(req.query);
  const result = await query<{ profissional_id: string }>(`
    select distinct profissional_id from odonto.agenda_eventos
     where empresa_id=$1 and ausencia_profissional and status<>'cancelado'
       and inicio_em < (($2::date+1)::timestamp at time zone 'America/Sao_Paulo')
       and fim_em > ($2::date::timestamp at time zone 'America/Sao_Paulo')`, [req.auth!.empresaId,data]);
  res.json({ profissionais: result.rows.map((row) => row.profissional_id) });
}));

router.get('/disponibilidade', asyncHandler(async (req, res) => {
  const input = availabilityQuerySchema.parse(req.query);
  res.json({ success: true, disponibilidade: await listProfessionalAvailability(req.auth!, input) });
}));

router.get('/disponibilidade/intervalo', asyncHandler(async (req, res) => {
  const timestamp = z.string().datetime({ offset: true });
  const input = z.object({ inicioEm: timestamp, fimEm: timestamp, diaInteiro: z.enum(['true','false']).default('false'),
    ignorarEventoId: z.string().uuid().optional() }).parse(req.query);
  const profissionais = await listProfessionalsForInterval(req.auth!, {
    inicioEm: new Date(input.inicioEm), fimEm: new Date(input.fimEm),
    diaInteiro: input.diaInteiro === 'true', ignorarEventoId: input.ignorarEventoId,
  });
  res.json({ success: true, profissionais });
}));

router.get('/eventos', asyncHandler(async (req, res) => {
  const input = scheduleQuerySchema.parse(req.query);
  res.json({ success: true, eventos: await listEvents(req.auth!, input) });
}));

router.get('/atendimentos-pendentes', asyncHandler(async (req,res) => {
  const { detalhes } = z.object({ detalhes:z.enum(['true','false']).default('false') }).parse(req.query);
  res.set('Cache-Control','no-store').json(await listPendingAttendance(req.auth!,detalhes === 'true'));
}));

router.post('/eventos', asyncHandler(async (req, res) => {
  const input = scheduleEventSchema.parse(req.body);
  res.status(201).json({ success: true, evento: await createEvent(req.auth!, input) });
}));

router.get('/eventos/:id', asyncHandler(async (req, res) => {
  const { id } = eventIdSchema.parse(req.params);
  res.json({ success: true, evento: await getEvent(req.auth!, id) });
}));

router.put('/eventos/:id', asyncHandler(async (req, res) => {
  const { id } = eventIdSchema.parse(req.params);
  const input = scheduleEventSchema.parse(req.body);
  res.json({ success: true, evento: await updateEvent(req.auth!, id, input) });
}));

router.patch('/eventos/:id/status', asyncHandler(async (req, res) => {
  const { id } = eventIdSchema.parse(req.params);
  const input = eventStatusSchema.parse(req.body);
  await updateEventStatus(req.auth!, id, input);
  res.json({ success: true, message: 'Status do agendamento atualizado.', evento: await getEvent(req.auth!, id) });
}));

router.get('/alertas-retorno', asyncHandler(async (req, res) => {
  const input = returnAlertQuerySchema.parse(req.query);
  res.json({ success: true, alertas: await listReturnAlerts(req.auth!, input) });
}));

router.post('/alertas-retorno', asyncHandler(async (req, res) => {
  const input = returnAlertSchema.parse(req.body);
  res.status(201).json({ success: true, alerta: await createReturnAlert(req.auth!, input) });
}));

router.patch('/alertas-retorno/:id/status', asyncHandler(async (req, res) => {
  const { id } = eventIdSchema.parse(req.params);
  const input = returnAlertStatusSchema.parse(req.body);
  await updateReturnAlertStatus(req.auth!, id, input);
  res.json({ success: true, message: 'Alerta de retorno atualizado.' });
}));

export default router;
