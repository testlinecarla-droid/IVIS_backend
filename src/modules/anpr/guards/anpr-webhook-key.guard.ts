import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import type { Request } from 'express';

/**
 * Device auth for the ANPR camera push webhook. Cameras cannot send a user JWT,
 * so the route is @Public() for the global AuthGuard and uses this shared key
 * instead. The key is read from `?key=` (the Hikvision HTTP-listening URL can
 * carry a query string) or the `X-Api-Key` header, and compared against
 * ANPR_WEBHOOK_KEY. If the env var is unset the webhook fails closed.
 */
@Injectable()
export class AnprWebhookKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const expected = process.env.ANPR_WEBHOOK_KEY?.trim();
    if (!expected) {
      throw new ServiceUnavailableException(
        'ANPR webhook key is not configured (set ANPR_WEBHOOK_KEY)',
      );
    }

    const req = context.switchToHttp().getRequest<Request>();
    const queryKey = req.query?.key;
    const headerKey = req.headers['x-api-key'];
    const presented =
      (typeof queryKey === 'string' ? queryKey : undefined) ??
      (typeof headerKey === 'string' ? headerKey : undefined);

    if (!presented || !this.safeEqual(presented.trim(), expected)) {
      throw new UnauthorizedException('Invalid or missing ANPR webhook key');
    }
    return true;
  }

  private safeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) {
      return false;
    }
    return timingSafeEqual(bufA, bufB);
  }
}
