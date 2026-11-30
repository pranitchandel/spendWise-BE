import type { NextFunction, Request, Response } from 'express';
import { sendSuccess } from '../../shared/utils/api-response.js';
import { env } from '../../config/env.js';
import { archiveEligibleTransactions } from './archive.service.js';
import {
  completeGoogleConnect,
  createGoogleConnectUrl,
  googleArchiveConnectionStatus,
} from './google-sheets.service.js';

export async function connectUrl(req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, { url: createGoogleConnectUrl(req.user!.userId) });
  } catch (error) {
    return next(error);
  }
}

export async function status(req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, await googleArchiveConnectionStatus(req.user!.userId));
  } catch (error) {
    return next(error);
  }
}

export async function archiveNextBatch(req: Request, res: Response, next: NextFunction) {
  try {
    return sendSuccess(res, await archiveEligibleTransactions(req.user!.userId));
  } catch (error) {
    return next(error);
  }
}

export async function googleCallback(req: Request, res: Response) {
  const frontendOrigin = env.CORS_ORIGIN.split(',')[0].trim();
  const redirect = new URL('/settings', frontendOrigin);

  console.log('[Google OAuth] Callback diagnostics:', {
    method: req.method,
    originalUrl: req.originalUrl.split('?')[0],
    queryKeys: Object.keys(req.query),
    hasCode: typeof req.query.code === 'string',
    hasState: typeof req.query.state === 'string',
    hasError: typeof req.query.error === 'string',
    error: req.query.error ?? null,
  });

  
  if (typeof req.query.error === 'string') {
    redirect.searchParams.set('archiveConnected', '0');
    redirect.searchParams.set(
      'archiveError',
      req.query.error === 'access_denied' ? 'access_denied' : 'google_oauth_rejected',
    );
    return res.redirect(302, redirect.toString());
  }
  try {
    if (typeof req.query.code !== 'string' || typeof req.query.state !== 'string') {
      redirect.searchParams.set('archiveError', 'invalid_callback');
      redirect.searchParams.set('archiveConnected', '0');
      return res.redirect(302, redirect.toString());
    }
    await completeGoogleConnect(req.query.code, req.query.state);
    redirect.searchParams.set('archiveConnected', '1');
  } catch (error) {
    redirect.searchParams.set('archiveConnected', '0');
    const message = error instanceof Error ? error.message.toLocaleLowerCase() : '';
    const errorCode = message.includes('state')
      ? 'invalid_state'
      : message.includes('offline access')
        ? 'offline_access_missing'
        : message.includes('service_disabled') || message.includes('accessnotconfigured') || message.includes('has not been used')
          ? 'google_sheets_api_disabled'
          : message.includes('access_token_scope_insufficient') || message.includes('insufficient authentication scopes')
            ? 'google_sheets_scope_missing'
            : message.includes('google sheets api permission_denied') || message.includes('google sheets api http_403')
              ? 'google_sheets_permission_denied'
              : message.includes('sheets api')
                ? 'google_sheets_error'
          : message.includes('authorization failed')
            ? 'google_token_exchange_failed'
            : 'oauth_callback_failed';
    redirect.searchParams.set('archiveError', errorCode);
  }
  return res.redirect(302, redirect.toString());
}