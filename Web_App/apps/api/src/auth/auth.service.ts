import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import { PrismaService } from '../prisma/prisma.service';
import { LoginDto, RefreshTokenDto, ChangePasswordDto, GoogleLoginDto } from './dto/auth.dto';
import { AuthenticatedUser } from '../common/decorators/current-user.decorator';

const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const BASE_LOGIN_COOLDOWN_MS = 15 * 1000;
const MAX_LOGIN_COOLDOWN_MS = 5 * 60 * 1000; // 15 minutes

@Injectable()
export class AuthService {
  private readonly failedLogins = new Map<string, { count: number; lockedUntil: number }>();

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
  ) {}

  private getLoginLockKey(identifier: string, clientIp?: string): string {
    return `${(clientIp || 'unknown').trim()}:${identifier.toLowerCase()}`;
  }

  private assertNotLocked(lockKey: string) {
    const entry = this.failedLogins.get(lockKey);
    if (!entry) return;

    const now = Date.now();
    // Expire stale tracking records after 15 minutes of inactivity
    if (entry.lockedUntil > 0 && now - entry.lockedUntil > 15 * 60 * 1000) {
      this.failedLogins.delete(lockKey);
      return;
    }

    if (entry.lockedUntil > now) {
      const waitSec = Math.max(1, Math.ceil((entry.lockedUntil - now) / 1000));
      throw new HttpException(
        `Too many failed login attempts. Please wait ${waitSec}s before trying again.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private recordFailedLogin(lockKey: string) {
    const prev = this.failedLogins.get(lockKey);
    const nextCount = (prev?.count || 0) + 1;
    let lockedUntil = 0;
    if (nextCount >= MAX_FAILED_LOGIN_ATTEMPTS) {
      const exponent = Math.min(nextCount - MAX_FAILED_LOGIN_ATTEMPTS, 4);
      const cooldownMs = Math.min(MAX_LOGIN_COOLDOWN_MS, BASE_LOGIN_COOLDOWN_MS * 2 ** exponent);
      lockedUntil = Date.now() + cooldownMs;
    }
    this.failedLogins.set(lockKey, { count: nextCount, lockedUntil });
  }

  async login(dto: LoginDto, clientIp?: string) {
    const identifier = dto.identifier.trim();
    const lockKey = this.getLoginLockKey(identifier, clientIp);
    this.assertNotLocked(lockKey);

    // 1. Find user by email or employee code (supporting code & email flexibly)
    let user = await this.prisma.user.findFirst({
      where: {
        OR: [
          { email: identifier },
          { email: identifier.toLowerCase() },
          { employeeCode: identifier },
          { employeeCode: identifier.toUpperCase() },
          { employeeCode: identifier.toLowerCase() },
          { employee: { employeeCode: identifier } },
          { employee: { employeeCode: identifier.toUpperCase() } },
          { employee: { employeeCode: identifier.toLowerCase() } },
        ],
      },
      include: {
        company: true,
        employee: {
          include: {
            department: true,
            designation: true,
            officeLocation: true,
            shift: true,
          },
        },
        roles: {
          include: {
            role: {
              include: {
                permissions: {
                  include: {
                    permission: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    // Always compare password against dummy hash on missing user to mitigate timing-based user enumeration
    const invalidLoginMsg = 'Invalid credentials. Please check your email/code and password.';
    if (!user) {
      await bcrypt.compare(
        dto.password,
        '$2b$10$CwTycUXWue0Thq9StjUM0uJ8uW7R5s5Q5qF6bM3d9dG1B9Z0tD7yW',
      );
      this.recordFailedLogin(lockKey);
      throw new UnauthorizedException(invalidLoginMsg);
    }

    // 2. Validate password
    const isPasswordValid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!isPasswordValid || user.status !== 'ACTIVE') {
      if (!isPasswordValid) {
        this.recordFailedLogin(lockKey);
      }
      throw new UnauthorizedException(invalidLoginMsg);
    }

    if (
      user.employee?.employmentStatus &&
      ['TERMINATED', 'RESIGNED'].includes(String(user.employee.employmentStatus))
    ) {
      throw new UnauthorizedException(invalidLoginMsg);
    }

    if (!user.isSuperAdmin && user.company && user.company.status !== 'ACTIVE') {
      throw new ForbiddenException(
        'Organization account is suspended or inactive. Contact your administrator.',
      );
    }

    this.failedLogins.delete(lockKey);

    // 3. Extract roles and permissions
    const roles = user.roles.map((r) => r.role.name.toString());
    const permissions = new Set<string>();
    user.roles.forEach((r) => {
      r.role.permissions.forEach((rp) => permissions.add(rp.permission.name));
    });

    // 4. Generate JWT tokens
    const tokens = await this.generateTokens({
      sub: user.id,
      email: user.email,
      employeeCode: user.employeeCode || undefined,
      companyId: user.companyId,
      roles,
      permissions: Array.from(permissions),
      isSuperAdmin: user.isSuperAdmin,
    });

    // 5. Update last login
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        employeeCode: user.employeeCode,
        isSuperAdmin: user.isSuperAdmin,
        mustChangePassword: user.passwordChangedAt === null,
        companyId: user.companyId,
        company: user.company
          ? {
              id: user.company.id,
              code: user.company.code,
              name: user.company.name,
              logoUrl: user.company.logoUrl,
            }
          : null,
        roles,
        permissions: Array.from(permissions),
        employee: user.employee
          ? {
              id: user.employee.id,
              firstName: user.employee.firstName,
              lastName: user.employee.lastName,
              fullName: `${user.employee.firstName} ${user.employee.lastName}`,
              email: user.employee.email,
              phone: user.employee.phone,
              avatarUrl: user.employee.avatarUrl,
              facePhotoUrl: user.employee.facePhotoUrl,
              faceEnrolled: Boolean(user.employee.faceEnrolledAt),
              faceEnrolledAt: user.employee.faceEnrolledAt,
              faceEnrollmentStatus: (user.employee as any).faceEnrollmentStatus || 'APPROVED',
              workLocationType: user.employee.workLocationType,
              employmentType: (user.employee as any).employmentType || (user.employee.workLocationType === 'OFF_SITE' ? 'FIELD' : 'OFFICE'),
              department: user.employee.department?.name,
              designation: user.employee.designation?.title,
              office: user.employee.officeLocation
                ? {
                    id: user.employee.officeLocation.id,
                    name: user.employee.officeLocation.name,
                    radiusMeters: user.employee.officeLocation.radiusMeters,
                    latitude: Number(user.employee.officeLocation.latitude),
                    longitude: Number(user.employee.officeLocation.longitude),
                  }
                : null,
              shift: user.employee.shift
                ? {
                    id: user.employee.shift.id,
                    name: user.employee.shift.name,
                    startTime: user.employee.shift.startTime,
                    endTime: user.employee.shift.endTime,
                    gracePeriodMinutes: user.employee.shift.gracePeriodMinutes,
                  }
                : null,
            }
          : null,
      },
      tokens,
    };
  }

  async googleLogin(dto: GoogleLoginDto) {
    const googleClientId = this.configService.getOrThrow<string>('GOOGLE_CLIENT_ID');
    if (!dto.idToken) {
      throw new UnauthorizedException('Google idToken is required');
    }

    const oauthClient = new OAuth2Client(googleClientId);
    const ticket = await oauthClient
      .verifyIdToken({
        idToken: dto.idToken,
        audience: googleClientId,
      })
      .catch(() => {
        throw new UnauthorizedException('Invalid Google token');
      });

    const payload = ticket.getPayload();
    if (!payload?.email || !payload.email_verified) {
      throw new UnauthorizedException('Google account email is missing or unverified');
    }

    const targetEmail = payload.email.trim().toLowerCase();

    // 2. Find user strictly by verified User.email (never via mutable Employee.email)
    const user = await this.prisma.user.findFirst({
      where: {
        OR: [
          { email: targetEmail },
          { email: targetEmail.toLowerCase() },
        ],
      },
      include: {
        company: true,
        employee: {
          include: {
            department: true,
            designation: true,
            officeLocation: true,
            shift: true,
          },
        },
        roles: {
          include: {
            role: {
              include: {
                permissions: {
                  include: {
                    permission: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedException(
        'Unable to authenticate this Google account. Please contact HR.',
      );
    }

    if (
      user.employee?.employmentStatus &&
      ['TERMINATED', 'RESIGNED'].includes(String(user.employee.employmentStatus))
    ) {
      throw new UnauthorizedException(
        'Unable to authenticate this Google account. Please contact HR.',
      );
    }

    if (!user.isSuperAdmin && user.company && user.company.status !== 'ACTIVE') {
      throw new ForbiddenException(
        'Organization account is suspended or inactive. Contact your administrator.',
      );
    }

    // 2. Extract roles and permissions
    const roles = user.roles.map((r) => r.role.name.toString());
    const permissions = new Set<string>();
    user.roles.forEach((r) => {
      r.role.permissions.forEach((rp) => permissions.add(rp.permission.name));
    });

    // 3. Generate JWT tokens
    const tokens = await this.generateTokens({
      sub: user.id,
      email: user.email,
      employeeCode: user.employeeCode || undefined,
      companyId: user.companyId,
      roles,
      permissions: Array.from(permissions),
      isSuperAdmin: user.isSuperAdmin,
    });

    // 4. Update last login
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        employeeCode: user.employeeCode,
        isSuperAdmin: user.isSuperAdmin,
        mustChangePassword: user.passwordChangedAt === null,
        companyId: user.companyId,
        company: user.company
          ? {
              id: user.company.id,
              code: user.company.code,
              name: user.company.name,
              logoUrl: user.company.logoUrl,
            }
          : null,
        roles,
        permissions: Array.from(permissions),
        employee: user.employee
          ? {
              id: user.employee.id,
              firstName: user.employee.firstName,
              lastName: user.employee.lastName,
              fullName: `${user.employee.firstName} ${user.employee.lastName}`,
              email: user.employee.email,
              phone: user.employee.phone,
              avatarUrl: user.employee.avatarUrl,
              facePhotoUrl: user.employee.facePhotoUrl,
              faceEnrolled: Boolean(user.employee.faceEnrolledAt),
              faceEnrolledAt: user.employee.faceEnrolledAt,
              faceEnrollmentStatus: (user.employee as any).faceEnrollmentStatus || 'APPROVED',
              workLocationType: user.employee.workLocationType,
              employmentType: (user.employee as any).employmentType || (user.employee.workLocationType === 'OFF_SITE' ? 'FIELD' : 'OFFICE'),
              department: user.employee.department?.name,
              designation: user.employee.designation?.title,
              office: user.employee.officeLocation
                ? {
                    id: user.employee.officeLocation.id,
                    name: user.employee.officeLocation.name,
                    radiusMeters: user.employee.officeLocation.radiusMeters,
                    latitude: Number(user.employee.officeLocation.latitude),
                    longitude: Number(user.employee.officeLocation.longitude),
                  }
                : null,
              shift: user.employee.shift
                ? {
                    id: user.employee.shift.id,
                    name: user.employee.shift.name,
                    startTime: user.employee.shift.startTime,
                    endTime: user.employee.shift.endTime,
                    gracePeriodMinutes: user.employee.shift.gracePeriodMinutes,
                  }
                : null,
            }
          : null,
      },
      tokens,
    };
  }

  async refreshToken(dto: RefreshTokenDto) {
    if (!dto.refreshToken) {
      throw new UnauthorizedException('Refresh token required');
    }
    const tokenHash = crypto.createHash('sha256').update(dto.refreshToken).digest('hex');

    const storedToken = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: {
        user: {
          include: {
            company: true,
            employee: {
              select: {
                id: true,
                employmentStatus: true,
              },
            },
            roles: {
              include: {
                role: {
                  include: {
                    permissions: {
                      include: {
                        permission: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!storedToken || storedToken.isRevoked || storedToken.expiresAt < new Date()) {
      throw new UnauthorizedException('Refresh token is invalid or expired. Please login again.');
    }

    if (!storedToken.user || storedToken.user.status !== 'ACTIVE') {
      throw new UnauthorizedException('User account is inactive or suspended. Please contact HR.');
    }

    if (
      storedToken.user.employee?.employmentStatus &&
      ['TERMINATED', 'RESIGNED'].includes(String(storedToken.user.employee.employmentStatus))
    ) {
      throw new UnauthorizedException('Employee access has been terminated. Please contact HR.');
    }

    if (
      !storedToken.user.isSuperAdmin &&
      storedToken.user.company &&
      storedToken.user.company.status !== 'ACTIVE'
    ) {
      throw new ForbiddenException('Organization account is suspended or inactive.');
    }

    // Atomically revoke current token and mint replacement to prevent TOCTOU double-refresh
    const newRawRefreshToken = crypto.randomBytes(40).toString('hex');
    const newRefreshTokenHash = crypto.createHash('sha256').update(newRawRefreshToken).digest('hex');

    const roles = storedToken.user.roles.map((r) => r.role.name.toString());
    const permissions = new Set<string>();
    storedToken.user.roles.forEach((r) => {
      r.role.permissions.forEach((rp) => permissions.add(rp.permission.name));
    });

    const payload = {
      sub: storedToken.user.id,
      email: storedToken.user.email,
      employeeCode: storedToken.user.employeeCode || undefined,
      companyId: storedToken.user.companyId,
      roles,
      permissions: Array.from(permissions),
      isSuperAdmin: storedToken.user.isSuperAdmin,
      sid: crypto.randomUUID(),
      authTime: Date.now(),
    };

    const accessToken = this.jwtService.sign(payload);
    const refreshExpiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000); // 90 days

    await this.prisma.$transaction(async (tx) => {
      if (tx.refreshToken?.updateMany) {
        const claimed = await tx.refreshToken.updateMany({
          where: { id: storedToken.id, isRevoked: false },
          data: {
            isRevoked: true,
            replacedByToken: newRefreshTokenHash,
          },
        });
        if (claimed.count !== 1) {
          throw new UnauthorizedException('Refresh token has already been used. Please login again.');
        }
      } else {
        await tx.refreshToken.update({
          where: { id: storedToken.id },
          data: {
            isRevoked: true,
            replacedByToken: newRefreshTokenHash,
          },
        });
      }

      await tx.refreshToken.create({
        data: {
          userId: storedToken.user.id,
          tokenHash: newRefreshTokenHash,
          expiresAt: refreshExpiresAt,
        },
      });
    });

    return {
      accessToken,
      refreshToken: newRawRefreshToken,
      expiresIn: 900, // 15 minutes default access token TTL
    };
  }

  async logout(user: AuthenticatedUser, refreshToken?: string) {
    if (refreshToken) {
      const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
      await this.prisma.refreshToken.updateMany({
        where: { tokenHash, userId: user.id },
        data: { isRevoked: true },
      });
    } else {
      // Revoke all tokens for this user
      await this.prisma.refreshToken.updateMany({
        where: { userId: user.id },
        data: { isRevoked: true },
      });
    }

    return { message: 'Logged out successfully' };
  }

  async changePassword(user: AuthenticatedUser, dto: ChangePasswordDto) {
    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException('New password must be different from current password');
    }

    const userRecord = await this.prisma.user.findUnique({ where: { id: user.id } });
    if (!userRecord) {
      throw new NotFoundException('User record not found');
    }

    const isMatch = await bcrypt.compare(dto.currentPassword, userRecord.passwordHash);
    if (!isMatch) {
      throw new BadRequestException('Current password does not match');
    }

    const newHash = await bcrypt.hash(dto.newPassword, 10);

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: newHash,
        passwordChangedAt: new Date(),
      },
    });

    // Revoke previous refresh tokens
    await this.prisma.refreshToken.updateMany({
      where: { userId: user.id },
      data: { isRevoked: true },
    });

    await this.prisma.auditLog?.create?.({
      data: {
        companyId: userRecord.companyId,
        actorId: user.id,
        actorEmail: userRecord.email,
        action: 'PASSWORD_CHANGED',
        entityName: 'User',
        entityId: user.id,
        reason: 'User changed account password',
      },
    });

    return { message: 'Password changed successfully. Please log in with your new password.' };
  }

  async getProfile(user: AuthenticatedUser) {
    const profile = await this.prisma.user.findUnique({
      where: { id: user.id },
      include: {
        company: true,
        employee: {
          include: {
            department: true,
            designation: true,
            officeLocation: true,
            shift: true,
            reportingManager: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                employeeCode: true,
                email: true,
              },
            },
          },
        },
        roles: {
          include: {
            role: true,
          },
        },
      },
    });

    if (!profile) {
      return profile;
    }

    const { passwordHash: _passwordHash, ...safeProfile } = profile as any;

    if (safeProfile.employee) {
      const { faceDescriptor: _fd, ...safeEmployee } = safeProfile.employee as any;
      return {
        ...safeProfile,
        employee: {
          ...safeEmployee,
          faceEnrolled: Boolean(safeProfile.employee.faceEnrolledAt),
        },
      };
    }

    return safeProfile;
  }

  private async generateTokens(payload: any) {
    const tokenPayload = {
      ...payload,
      sid: payload.sid || crypto.randomUUID(),
      authTime: payload.authTime ?? Date.now(),
    };
    const accessToken = this.jwtService.sign(tokenPayload);

    const rawRefreshToken = crypto.randomBytes(40).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawRefreshToken).digest('hex');
    const refreshExpiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000); // 90 days

    await this.prisma.refreshToken.create({
      data: {
        userId: payload.sub,
        tokenHash,
        expiresAt: refreshExpiresAt,
      },
    });

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      expiresIn: 900, // 15 minutes default access token TTL
    };
  }
}
