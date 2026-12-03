import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../database/pool';
import { asyncHandler } from '../../utils/async-handler';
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
  updateEventStatus,
  updateReturnAlertStatus,
} from './schedule.service';

const router = Router();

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
