import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../utils/async-handler';
import { eventStatusSchema } from '../schedule/schedule.schemas';
import { teethSchema } from '../dental/dental.rules';
import {
  clinicDate, createProfessionalAbsence, issueProfessionalCertificate, professionalAction, professionalAgenda,
  professionalAttendance, professionalCertificates, professionalProcedureOptions,
  proposalAvailability, proposeAppointmentTime, removeProfessionalAbsence,
} from './portal.service';

const router = Router();
const params = z.object({ id: z.string().uuid() });
const date = z.string().date();
const versaoHorario = z.number().int().positive();
const action = z.discriminatedUnion('acao', [
  z.object({ acao: z.literal('confirmar'), versaoHorario }),
  z.object({ acao: z.literal('chegada'), versaoHorario }),
  z.object({ acao: z.literal('atraso'), versaoHorario, minutos: z.number().int().min(1).max(240) }),
  z.object({ acao: z.literal('troca'), versaoHorario, motivo: z.string().trim().min(3).max(160) }),
]);
const proposal = z.object({
  inicioEm: z.string().datetime({ offset: true }),
  versaoHorario,
  motivo: z.string().trim().max(160).optional(),
});

router.get('/agenda', asyncHandler(async (req, res) => {
  const input = z.object({ data: date.optional(), dias: z.coerce.number().int().min(1).max(31).default(1),
    visao: z.enum(['agenda', 'historico', 'pendentes']).default('agenda'),
    agendamentoId:z.string().uuid().optional() }).parse(req.query);
  res.json(await professionalAgenda(req.auth!, input.data ?? clinicDate(), input.dias,
    input.agendamentoId ? 'pendentes' : input.visao, input.agendamentoId));
}));
router.get('/procedimentos', asyncHandler(async (req,res) => {
  const { busca } = z.object({ busca:z.string().trim().max(100).default('') }).parse(req.query);
  res.json({ procedimentos:await professionalProcedureOptions(req.auth!,busca) });
}));
router.patch('/agenda/:id/atendimento', asyncHandler(async (req, res) => {
  const { id } = params.parse(req.params);
  const input = z.object({ versaoHorario, procedimento:z.object({
    catalogoProcedimentoId:z.string().uuid(), dentes:teethSchema.default([]),
  }).optional() }).parse(req.body);
  await professionalAttendance(req.auth!, id, input.versaoHorario, eventStatusSchema.parse(req.body), input.procedimento);
  res.status(204).end();
}));
router.get('/agenda/:id/atestados', asyncHandler(async (req, res) => {
  res.json({ documentos: await professionalCertificates(req.auth!, params.parse(req.params).id) });
}));
router.post('/agenda/:id/atestados', asyncHandler(async (req, res) => {
  const input = z.object({ descricao: z.string().trim().min(3).max(5000),
    diasAfastamento: z.number().int().min(0).max(365) }).parse(req.body);
  const documento = await issueProfessionalCertificate(req.auth!, params.parse(req.params).id, input);
  res.status(201).json({ documento });
}));
router.patch('/agenda/:id/acao', asyncHandler(async (req, res) => {
  const { id } = params.parse(req.params);
  await professionalAction(req.auth!, id, action.parse(req.body));
  res.status(204).end();
}));
router.get('/agenda/:id/disponibilidade', asyncHandler(async (req, res) => {
  const { id } = params.parse(req.params);
  const input = z.object({ data: date }).parse(req.query);
  res.json({ disponibilidade: await proposalAvailability(req.auth!, id, input.data) });
}));
router.post('/agenda/:id/propostas', asyncHandler(async (req, res) => {
  const { id } = params.parse(req.params);
  const input = proposal.parse(req.body);
  await proposeAppointmentTime(req.auth!, id, input.inicioEm, input.versaoHorario, input.motivo);
  res.status(201).json({ message: 'Proposta enviada ao paciente.' });
}));
router.post('/ausencias', asyncHandler(async (req, res) => {
  const { data } = z.object({ data: date }).parse(req.body);
  await createProfessionalAbsence(req.auth!, data);
  res.status(201).json({ message: 'Ausencia registrada.' });
}));
router.delete('/ausencias/:id', asyncHandler(async (req, res) => {
  await removeProfessionalAbsence(req.auth!, params.parse(req.params).id);
  res.status(204).end();
}));

export default router;
