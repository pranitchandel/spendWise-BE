import type { NextFunction, Request, Response } from 'express';
import { sendSuccess } from '../../shared/utils/api-response.js';
import { getMongoStorageStatus } from './storage.service.js';

export async function storageStatus(_req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, await getMongoStorageStatus());
  } catch (error) {
    return next(error);
  }
}
