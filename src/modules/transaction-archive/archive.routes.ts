import { Router } from 'express';
import { authMiddleware } from '../../middlewares/auth.middleware.js';
import * as controller from './archive.controller.js';

export const transactionArchiveRouter = Router();

transactionArchiveRouter.get('/google/callback', controller.googleCallback);
transactionArchiveRouter.use(authMiddleware);
transactionArchiveRouter.get('/google/connect-url', controller.connectUrl);
transactionArchiveRouter.get('/google/status', controller.status);
transactionArchiveRouter.post('/run', controller.archiveNextBatch);