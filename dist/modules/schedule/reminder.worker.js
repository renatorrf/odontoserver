"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.processUpcomingAppointmentReminders = processUpcomingAppointmentReminders;
exports.startAppointmentReminderWorker = startAppointmentReminderWorker;
const pool_1 = require("../../database/pool");
const schedule_notification_service_1 = require("./schedule-notification.service");
const push_service_1 = require("../portal-push/push.service");
const pending_attendance_worker_1 = require("./pending-attendance.worker");
let running = false;
async function processUpcomingAppointmentReminders() {
    if (running)
        return 0;
    running = true;
    try {
        const twoHourEventIds = await (0, pool_1.transaction)(async (client) => {
            const result = await client.query(`select id from odonto.agenda_eventos
          where tipo = 'consulta'
            and status in ('agendado', 'confirmado')
            and lembrete_duas_horas_habilitado = true
            and lembrete_duas_horas_enviado_em is null
            and inicio_em > now()
            and inicio_em <= now() + interval '2 hours'
          order by inicio_em
          for update skip locked
          limit 50`);
            if (result.rows.length) {
                await client.query(`update odonto.agenda_eventos
              set lembrete_duas_horas_enviado_em = now()
            where id = any($1::uuid[])`, [result.rows.map((row) => row.id)]);
            }
            return result.rows.map((row) => row.id);
        });
        for (const eventId of twoHourEventIds) {
            await (0, schedule_notification_service_1.sendScheduleNotification)(eventId, 'lembrete_duas_horas');
        }
        const threeDayEventIds = await (0, pool_1.transaction)(async (client) => {
            const result = await client.query(`select id from odonto.agenda_eventos
          where tipo = 'consulta'
            and retorno_ortodontico = true
            and status in ('agendado', 'confirmado')
            and lembrete_tres_dias_enviado_em is null
            and inicio_em > now()
            and inicio_em <= now() + interval '3 days'
          order by inicio_em
          for update skip locked
          limit 50`);
            if (result.rows.length) {
                await client.query(`update odonto.agenda_eventos
              set lembrete_tres_dias_enviado_em = now()
            where id = any($1::uuid[])`, [result.rows.map((row) => row.id)]);
            }
            return result.rows.map((row) => row.id);
        });
        for (const eventId of threeDayEventIds) {
            await (0, schedule_notification_service_1.sendScheduleNotification)(eventId, 'lembrete_retorno_tres_dias');
        }
        return twoHourEventIds.length + threeDayEventIds.length;
    }
    finally {
        running = false;
    }
}
function startAppointmentReminderWorker() {
    const tick = () => {
        void (0, pending_attendance_worker_1.dispatchPendingAttendanceAlerts)().catch(error => console.error('pending attendance push failed', error));
        void processUpcomingAppointmentReminders()
            .catch((error) => console.error('appointment reminder failed', error))
            .finally(() => (0, push_service_1.processPushQueue)().catch(() => console.error('portal push queue failed')));
    };
    tick();
    const timer = setInterval(tick, 60_000);
    timer.unref();
    return timer;
}
