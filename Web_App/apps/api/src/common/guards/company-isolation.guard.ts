import { Injectable, CanActivate, ExecutionContext, ForbiddenException, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthenticatedUser } from '../decorators/current-user.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

@Injectable()
export class CompanyIsolationGuard implements CanActivate {
  constructor(@Optional() private readonly reflector?: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (this.reflector) {
      const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
      if (isPublic) {
        return true;
      }
    }

    const request = context.switchToHttp().getRequest();
    const user = request.user as AuthenticatedUser;

    if (!user) {
      throw new ForbiddenException('User session required for company authorization');
    }

    // Only Super Admin can access across companies
    if (user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN')) {
      const explicitCompany =
        request.headers?.['x-company-id'] ||
        request.query?.companyId ||
        request.params?.companyId ||
        request.body?.companyId;

      request.activeCompanyId =
        explicitCompany === 'ALL'
          ? null
          : explicitCompany || user.companyId || null;
      return true;
    }

    // Every other user MUST have an assigned company
    if (!user.companyId) {
      throw new ForbiddenException('User is not assigned to any authorized company');
    }

    // Check if the request explicitly targets another company
    const requestedCompanyId =
      request.params?.companyId ||
      request.query?.companyId ||
      request.body?.companyId ||
      request.headers?.['x-company-id'];

    if (
      requestedCompanyId &&
      requestedCompanyId !== 'null' &&
      requestedCompanyId !== 'undefined' &&
      requestedCompanyId !== user.companyId
    ) {
      throw new ForbiddenException(
        'Cross-company access violation. You are not authorized to view or mutate data for another company.',
      );
    }

    // Force companyId to user's authorized company in all request parameters
    request.activeCompanyId = user.companyId;

    return true;
  }
}
