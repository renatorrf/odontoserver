"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const zod_1 = require("zod");
const pool_1 = require("../../database/pool");
const async_handler_1 = require("../../utils/async-handler");
const schedule_schemas_1 = require("./schedule.schemas");
const availability_service_1 = require("./availability.service");
const schedule_service_1 = require("./schedule.service");
const router = (0, express_1.Router)();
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
