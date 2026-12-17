import { createHash, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { asyncHandler } from '../../utils/async-handler';
import { notFound, unauthorized } from '../../utils/http-error';
import { dispatchPendingAttendanceAlerts } from './pending-attendance.worker';

export const pendingAttendanceJobRoutes = Router();
const digest = (value: string) => createHash('sha256').update(value).digest();

pendingAttendanceJobRoutes.post('/alertas-atendimento', asyncHandler(async (req,res) => {
  const secret = process.env.APPOINTMENT_WORKER_SECRET?.trim();
  if (!secret || secret.length < 32) throw notFound();
  if (!timingSafeEqual(digest(req.get('Authorization') ?? ''),digest(`Bearer ${secret}`))) throw unauthorized();
  res.set('Cache-Control','no-store').json({ enfileirados:await dispatchPendingAttendanceAlerts() });
}));
