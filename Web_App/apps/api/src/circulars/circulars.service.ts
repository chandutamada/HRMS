import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TrackingGateway } from '../tracking/tracking.gateway';
import { CreateCircularDto } from './dto/circular.dto';
import { AuthenticatedUser } from '../common/decorators/current-user.decorator';
import { CircularStatus, NotificationType } from '@prisma/client';

@Injectable()
export class CircularsService {
  constructor(
    private prisma: PrismaService,
    @Optional() private trackingGateway?: TrackingGateway,
  ) {}

  async create(dto: CreateCircularDto, user: AuthenticatedUser) {
    if (!dto.targetCompanyCodes || dto.targetCompanyCodes.length === 0) {
      throw new BadRequestException('At least one target company must be selected');
    }

    // Resolve companies
    const companies = await this.prisma.company.findMany({
      where: { code: { in: dto.targetCompanyCodes } },
    });

    if (companies.length === 0) {
      throw new BadRequestException('Invalid target companies specified');
    }

    // Non-superadmin can only target their own company
    if (!user.isSuperAdmin && !user.roles.includes('SUPER_ADMIN')) {
      const unauthorized = companies.some((c) => c.id !== user.companyId);
      if (unauthorized) {
        throw new ForbiddenException('You can only target circulars to your assigned company');
      }
    }

    const effectiveStatus = dto.status ?? CircularStatus.PUBLISHED;

    const circular = await this.prisma.$transaction(async (tx) => {
      const created = await tx.circular.create({
        data: {
          title: dto.title,
          content: dto.content,
          status: effectiveStatus,
          requiresAcknowledgement: dto.requiresAcknowledgement !== undefined ? dto.requiresAcknowledgement : false,
          publishedAt: effectiveStatus === CircularStatus.PUBLISHED ? new Date() : null,
          createdById: user.id,
        },
      });

      // Target companies
      for (const comp of companies) {
        await tx.circularTargetCompany.create({
          data: {
            circularId: created.id,
            companyId: comp.id,
          },
        });
      }

      // Create in-app notifications for employees of targeted companies
      if (effectiveStatus === CircularStatus.PUBLISHED) {
        const targetEmployees = await tx.employee.findMany({
          where: { companyId: { in: companies.map((c) => c.id) } },
          select: { userId: true, companyId: true },
        });

        for (const emp of targetEmployees) {
          await tx.notification.create({
            data: {
              userId: emp.userId,
              companyId: emp.companyId,
              type: NotificationType.CIRCULAR,
              referenceId: created.id,
              title: `New Circular: ${dto.title}`,
              message: dto.content.slice(0, 150) + (dto.content.length > 150 ? '...' : ''),
            },
          });
        }
      }

      return created;
    });

    if (this.trackingGateway && effectiveStatus === CircularStatus.PUBLISHED) {
      try {
        const payload = {
          id: circular.id,
          title: circular.title,
          content: circular.content,
          published_at: circular.publishedAt,
          requires_acknowledgement: circular.requiresAcknowledgement,
        };
        const notifPayload = {
          title: `New Circular: ${circular.title}`,
          message: circular.content.slice(0, 150),
          type: 'CIRCULAR',
          referenceId: circular.id,
          created_at: new Date().toISOString(),
        };
        let targetRoom = this.trackingGateway.server?.to('hr:super_admin');
        for (const comp of companies) {
          targetRoom = targetRoom?.to(`company:${comp.id}`);
        }
        targetRoom?.emit('circular:new', payload);
        targetRoom?.emit('notification:new', notifPayload);
      } catch (_) {}
    }

    return circular;
  }

  async findAll(user: AuthenticatedUser) {
    const isSuperAdmin = Boolean(user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN'));
    if (!isSuperAdmin && !user.companyId) {
      return [];
    }

    const whereClause: any = { status: CircularStatus.PUBLISHED };

    if (!isSuperAdmin && user.companyId) {
      whereClause.targetCompanies = {
        some: {
          companyId: user.companyId,
        },
      };
    }

    const circulars = await this.prisma.circular.findMany({
      where: whereClause,
      include: {
        targetCompanies: {
          where: !isSuperAdmin && user.companyId ? { companyId: user.companyId } : undefined,
          include: {
            company: {
              select: { id: true, code: true, name: true },
            },
          },
        },
        acknowledgements: user.employeeId
          ? {
              where: { employeeId: user.employeeId },
              take: 1,
            }
          : false,
        _count: {
          select: { acknowledgements: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return circulars.map((c) => ({
      ...c,
      ...(isSuperAdmin ? {} : { _count: undefined }),
      isAcknowledged: user.employeeId ? (c.acknowledgements?.length || 0) > 0 : false,
      acknowledgedAt: (user.employeeId && c.acknowledgements?.[0]?.acknowledgedAt) || null,
      targetCompanyNames: c.targetCompanies.map((tc) => tc.company.name),
      targetCompanyCodes: c.targetCompanies.map((tc) => tc.company.code),
    }));
  }

  async acknowledge(id: string, user: AuthenticatedUser) {
    if (!user.employeeId) {
      throw new BadRequestException('Employee profile required to acknowledge circular');
    }

    const circular = await this.prisma.circular.findUnique({
      where: { id },
      include: { targetCompanies: true },
    });

    if (!circular) {
      throw new NotFoundException('Circular not found');
    }

    if (circular.status !== CircularStatus.PUBLISHED) {
      throw new BadRequestException('Cannot acknowledge an unpublished circular');
    }

    // Verify company eligibility
    const isTargeted = circular.targetCompanies.some((tc) => tc.companyId === user.companyId);
    if (!isTargeted && !user.isSuperAdmin) {
      throw new ForbiddenException('Circular not applicable to your company');
    }

    return this.prisma.circularAcknowledgement.upsert({
      where: {
        circularId_employeeId: {
          circularId: id,
          employeeId: user.employeeId,
        },
      },
      update: { acknowledgedAt: new Date() },
      create: {
        circularId: id,
        employeeId: user.employeeId,
        acknowledgedAt: new Date(),
      },
    });
  }

  async getStats(id: string, user: AuthenticatedUser) {
    const isSuperAdmin = Boolean(user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN'));

    const circular = await this.prisma.circular.findUnique({
      where: { id },
      include: {
        targetCompanies: { include: { company: true } },
        acknowledgements: {
          where: !isSuperAdmin && user.companyId ? { employee: { companyId: user.companyId } } : undefined,
          include: {
            employee: {
              select: {
                id: true,
                companyId: true,
                firstName: true,
                lastName: true,
                employeeCode: true,
                department: { select: { name: true } },
              },
            },
          },
        },
      },
    });

    if (!circular) {
      throw new NotFoundException('Circular not found');
    }

    const isTargeted = circular.targetCompanies.some((tc) => tc.companyId === user.companyId);
    if (!isSuperAdmin && !isTargeted) {
      throw new ForbiddenException('Access denied to circular statistics for another company');
    }

    const scopedCompanyIds = isSuperAdmin
      ? circular.targetCompanies.map((t) => t.companyId)
      : [user.companyId!].filter(Boolean);

    const totalTargetEmployees =
      scopedCompanyIds.length > 0
        ? await this.prisma.employee.count({
            where: { companyId: { in: scopedCompanyIds } },
          })
        : 0;

    const scopedAcknowledgements = (isSuperAdmin
      ? circular.acknowledgements
      : circular.acknowledgements.filter(
          (a: any) => !a.employee?.companyId || a.employee.companyId === user.companyId,
        )
    ).map((a: any) => {
      if (!a.employee) return a;
      const { companyId: _cid, ...safeEmp } = a.employee;
      return { ...a, employee: safeEmp };
    });

    return {
      circularId: id,
      title: circular.title,
      totalTargetEmployees,
      totalAcknowledged: scopedAcknowledgements.length,
      acknowledgementRate:
        totalTargetEmployees > 0
          ? `${Math.round((scopedAcknowledgements.length / totalTargetEmployees) * 100)}%`
          : '0%',
      acknowledgements: scopedAcknowledgements,
    };
  }

  async remove(id: string, user: AuthenticatedUser) {
    const circular = await this.prisma.circular.findUnique({
      where: { id },
      include: { targetCompanies: true },
    });
    if (!circular) {
      throw new NotFoundException('Circular not found');
    }

    const isSuperAdmin = Boolean(user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN'));
    if (!isSuperAdmin) {
      const targetIds = circular.targetCompanies.map((tc) => tc.companyId);
      const unauthorized =
        !user.companyId ||
        targetIds.length === 0 ||
        targetIds.some((cid) => cid !== user.companyId);
      if (unauthorized) {
        throw new ForbiddenException('You can only delete circulars scoped strictly to your company');
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.notification.deleteMany({
        where: {
          type: NotificationType.CIRCULAR,
          referenceId: id,
        },
      });
      await tx.circular.delete({ where: { id } });
      await tx.auditLog?.create?.({
        data: {
          companyId: user.companyId || circular.targetCompanies[0]?.companyId || null,
          actorId: user.id,
          actorEmail: user.email,
          action: 'CIRCULAR_DELETED',
          entityName: 'Circular',
          entityId: id,
          beforeJson: JSON.stringify({ id: circular.id, title: circular.title }),
          reason: 'HR deleted circular',
        },
      });
    });

    if (this.trackingGateway) {
      try {
        let room = this.trackingGateway.server?.to('hr:super_admin');
        for (const tc of circular.targetCompanies) {
          room = room?.to(`company:${tc.companyId}`);
        }
        room?.emit('circular:deleted', { id });
      } catch (_) {}
    }

    return { success: true, deletedId: id };
  }
}
