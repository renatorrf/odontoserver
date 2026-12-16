"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const pending_attendance_1 = require("./pending-attendance");
const zod_1 = require("zod");
const pool_1 = require("../../database/pool");
const async_handler_1 = require("../../utils/async-handler");
const permissions_1 = require("../../middlewares/permissions");
const appointment_contracts_1 = require("./appointment-contracts");
const contract_signatures_1 = require("./contract-signatures");
const schedule_schemas_1 = require("./schedule.schemas");
const availability_service_1 = require("./availability.service");
const schedule_service_1 = require("./schedule.service");
const router = (0, express_1.Router)();
router.get('/colunas-dia', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const { data } = zod_1.z.object({ data: zod_1.z.string().date() }).parse(req.query);
    const { rows } = await (0, pool_1.query)(`select profissional_id as "profissionalId",
    hora_inicio::text as inicio, hora_fim::text as fim
    from odonto.profissional_disponibilidades where empresa_id=$1 and ativo
    and dia_semana=extract(dow from $2::date) order by hora_inicio`, [req.auth.empresaId, data]);
    res.json({ horarios: rows });
}));
router.get('/eventos/:id/contratos', (0, permissions_1.requirePermission)('agenda.editar'), (0, permissions_1.requirePermission)('menu.pacientes'), (0, async_handler_1.asyncHandler)(async (req, res) => {
    const { id } = schedule_schemas_1.eventIdSchema.parse(req.params);
    res.set('Cache-Control', 'no-store').json(await (0, appointment_contracts_1.getAppointmentContracts)(req.auth, id));
}));
router.post('/eventos/:id/contratos/assinatura', (0, permissions_1.requirePermission)('agenda.editar'), (0, permissions_1.requirePermission)('menu.pacientes'), (0, async_handler_1.asyncHandler)(async (req, res) => {
    const { id } = schedule_schemas_1.eventIdSchema.parse(req.params);
    const { modeloId } = zod_1.z.object({ modeloId: zod_1.z.string().min(1).max(100) }).parse(req.body);
    res.set('Cache-Control', 'no-store').status(201).json(await (0, contract_signatures_1.issueContractSignature)(req.auth, id, modeloId));
}));
router.get('/eventos/:id/contratos/assinatura/:requestId', (0, permissions_1.requirePermission)('agenda.editar'), (0, permissions_1.requirePermission)('menu.pacientes'), (0, async_handler_1.asyncHandler)(async (req, res) => {
    const { id, requestId } = schedule_schemas_1.eventIdSchema.extend({ requestId: zod_1.z.string().uuid() }).parse(req.params);
    const { rows: [record] } = await (0, pool_1.query)(`select case when assinado_em is not null then 'assinado'
    when expira_em<=now() or revogado_em is not null or tentativas>=5 then 'indisponivel'
    else 'aguardando' end as status from odonto.assinaturas_contratos where empresa_id=$1 and agendamento_id=$2 and id=$3`, [req.auth.empresaId, id, requestId]);
    res.set('Cache-Control', 'no-store');
    if (!record) {
        res.status(404).json({ message: 'Solicitação não encontrada.' });
        return;
    }
    res.json(record);
}));
router.patch('/eventos/:id/profissional', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const { id } = schedule_schemas_1.eventIdSchema.parse(req.params);
    const input = zod_1.z.object({ profissionalId: zod_1.z.string().uuid(), profissionalAnteriorId: zod_1.z.string().uuid().nullable(),
        inicioEm: zod_1.z.string().datetime({ offset: true }), fimEm: zod_1.z.string().datetime({ offset: true }),
        novoInicioEm: zod_1.z.string().datetime({ offset: true }).optional() }).parse(req.body);
    res.json({ evento: await (0, schedule_service_1.transferEvent)(req.auth, id, input) });
}));
router.get('/ausencias', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const { data } = zod_1.z.object({ data: zod_1.z.string().date() }).parse(req.query);
    const result = await (0, pool_1.query)(`
    select distinct profissional_id from odonto.agenda_eventos
     where empresa_id=$1 and ausencia_profissional and status<>'cancelado'
       and inicio_em < (($2::date+1)::timestamp at time zone 'America/Sao_Paulo')
       and fim_em > ($2::date::timestamp at time zone 'America/Sao_Paulo')`, [req.auth.empresaId, data]);
    res.json({ profissionais: result.rows.map((row) => row.profissional_id) });
}));
router.get('/disponibilidade', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const input = schedule_schemas_1.availabilityQuerySchema.parse(req.query);
    res.json({ success: true, disponibilidade: await (0, availability_service_1.listProfessionalAvailability)(req.auth, input) });
}));
router.get('/disponibilidade/intervalo', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const timestamp = zod_1.z.string().datetime({ offset: true });
    const input = zod_1.z.object({ inicioEm: timestamp, fimEm: timestamp, diaInteiro: zod_1.z.enum(['true', 'false']).default('false'),
        ignorarEventoId: zod_1.z.string().uuid().optional() }).parse(req.query);
    const profissionais = await (0, availability_service_1.listProfessionalsForInterval)(req.auth, {
        inicioEm: new Date(input.inicioEm), fimEm: new Date(input.fimEm),
        diaInteiro: input.diaInteiro === 'true', ignorarEventoId: input.ignorarEventoId,
    });
    res.json({ success: true, profissionais });
}));
router.get('/eventos', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const input = schedule_schemas_1.scheduleQuerySchema.parse(req.query);
    res.json({ success: true, eventos: await (0, schedule_service_1.listEvents)(req.auth, input) });
}));
router.get('/atendimentos-pendentes', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const { detalhes } = zod_1.z.object({ detalhes: zod_1.z.enum(['true', 'false']).default('false') }).parse(req.query);
    res.set('Cache-Control', 'no-store').json(await (0, pending_attendance_1.listPendingAttendance)(req.auth, detalhes === 'true'));
}));
router.post('/eventos', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const input = schedule_schemas_1.scheduleEventSchema.parse(req.body);
    res.status(201).json({ success: true, evento: await (0, schedule_service_1.createEvent)(req.auth, input) });
}));
router.get('/eventos/:id', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const { id } = schedule_schemas_1.eventIdSchema.parse(req.params);
    res.json({ success: true, evento: await (0, schedule_service_1.getEvent)(req.auth, id) });
}));
router.put('/eventos/:id', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const { id } = schedule_schemas_1.eventIdSchema.parse(req.params);
    const input = schedule_schemas_1.scheduleEventSchema.parse(req.body);
    res.json({ success: true, evento: await (0, schedule_service_1.updateEvent)(req.auth, id, input) });
}));
router.patch('/eventos/:id/status', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const { id } = schedule_schemas_1.eventIdSchema.parse(req.params);
    const input = schedule_schemas_1.eventStatusSchema.parse(req.body);
    await (0, schedule_service_1.updateEventStatus)(req.auth, id, input);
    res.json({ success: true, message: 'Status do agendamento atualizado.', evento: await (0, schedule_service_1.getEvent)(req.auth, id) });
}));
router.get('/alertas-retorno', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const input = schedule_schemas_1.returnAlertQuerySchema.parse(req.query);
    res.json({ success: true, alertas: await (0, schedule_service_1.listReturnAlerts)(req.auth, input) });
}));
router.post('/alertas-retorno', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const input = schedule_schemas_1.returnAlertSchema.parse(req.body);
    res.status(201).json({ success: true, alerta: await (0, schedule_service_1.createReturnAlert)(req.auth, input) });
}));
router.patch('/alertas-retorno/:id/status', (0, async_handler_1.asyncHandler)(async (req, res) => {
    const { id } = schedule_schemas_1.eventIdSchema.parse(req.params);
    const input = schedule_schemas_1.returnAlertStatusSchema.parse(req.body);
    await (0, schedule_service_1.updateReturnAlertStatus)(req.auth, id, input);
    res.json({ success: true, message: 'Alerta de retorno atualizado.' });
}));
exports.default = router;
