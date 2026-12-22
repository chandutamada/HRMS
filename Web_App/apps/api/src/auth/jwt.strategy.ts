import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { AuthenticatedUser } from '../common/decorators/current-user.decorator';
import { parseCookieValue } from '../common/utils/cookies.util';

export interface JwtPayload {
  sub: string;
  email: string;
  employeeCode?: string;
  companyId?: string | null;
  roles: string[];
  permissions: string[];
  isSuperAdmin: boolean;
  sid?: string;
  iat?: number;
  authTime?: number;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private configService: ConfigService,
    private prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        (req: any) => parseCookieValue(req?.headers?.cookie, 'hrms_access_token') || null,
      ]),
      ignoreExpiration: false,
      secretOrKey: configService.getOrThrow<string>('JWT_SECRET'),
    });
  }

  async validate(payload: JwtPayload): Promise<AuthenticatedUser> {
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        employeeCode: true,
        status: true,
        isSuperAdmin: true,
        companyId: true,
        passwordChangedAt: true,
        company: { select: { code: true, status: true } },
        employee: { select: { id: true, officeLocationId: true, employmentStatus: true } },
        roles: {
          select: {
            role: {
              select: {
                name: true,
                permissions: {
                  select: {
                    permission: { select: { name: true } },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Account is inactive, suspended, or does not exist');
    }

    if (
      user.employee?.employmentStatus &&
      ['TERMINATED', 'RESIGNED'].includes(String(user.employee.employmentStatus))
    ) {
      throw new UnauthorizedException('Employee access has been terminated');
    }

    if (!user.isSuperAdmin && user.company && user.company.status !== 'ACTIVE') {
      throw new UnauthorizedException('Company account is suspended or inactive');
    }

    const tokenIssuedMs =
      typeof payload.authTime === 'number'
        ? payload.authTime
        : typeof payload.iat === 'number'
          ? payload.iat * 1000
          : null;

    if (tokenIssuedMs !== null) {
      if (user.passwordChangedAt) {
        const changedMs =
          typeof payload.authTime === 'number'
            ? user.passwordChangedAt.getTime()
            : Math.floor(user.passwordChangedAt.getTime() / 1000) * 1000;
        if (tokenIssuedMs < changedMs) {
          throw new UnauthorizedException('Password has been changed. Please log in again.');
        }
      } else {
        const lastReset = await this.prisma.auditLog?.findFirst?.({
          where: {
            entityName: 'User',
            entityId: user.id,
            action: 'EMPLOYEE_PASSWORD_RESET',
          },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        });
        if (lastReset?.createdAt) {
          const resetMs =
            typeof payload.authTime === 'number'
              ? lastReset.createdAt.getTime()
              : Math.floor(lastReset.createdAt.getTime() / 1000) * 1000;
          if (tokenIssuedMs < resetMs) {
            throw new UnauthorizedException('Password was reset. Please log in again.');
          }
        }
      }
    }

    const roles = user.roles.map((r) => r.role.name.toString());
    const permissions = new Set<string>();
    user.roles.forEach((r) => {
      r.role.permissions.forEach((rp) => permissions.add(rp.permission.name));
    });

    return {
      id: user.id,
      email: user.email,
      employeeCode: user.employeeCode || undefined,
      isSuperAdmin: user.isSuperAdmin,
      companyId: user.companyId,
      companyCode: user.company?.code || null,
      roles,
      permissions: Array.from(permissions),
      employeeId: user.employee?.id || null,
      officeLocationId: user.employee?.officeLocationId || null,
      sessionId: payload.sid || null,
    };
  }
}
