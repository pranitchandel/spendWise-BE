import { Router } from 'express';
import { authMiddleware } from '../../middlewares/auth.middleware.js';
import { storageStatus } from './system.controller.js';

export const systemRouter = Router();

systemRouter.use(authMiddleware);
systemRouter.get('/storage', storageStatus);
