import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TrackingGateway } from '../tracking/tracking.gateway';
import { AuthenticatedUser } from '../common/decorators/current-user.decorator';
import { NotificationType } from '@prisma/client';
import { CreateFeedDto, SaveThoughtDto } from './dto/notification.dto';

export { CreateFeedDto, SaveThoughtDto };

@Injectable()
export class NotificationsService {
  constructor(
    private prisma: PrismaService,
    @Optional() private trackingGateway?: TrackingGateway,
  ) {}

  async findAll(user: AuthenticatedUser, unreadOnly?: boolean) {
    const where: any = { userId: user.id };
    if (unreadOnly) {
      where.isRead = false;
    }

    const notifications = await this.prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    const unreadCount = await this.prisma.notification.count({
      where: { userId: user.id, isRead: false },
    });

    return {
      unreadCount,
      notifications,
    };
  }

  async getFeed(user: AuthenticatedUser) {
    const whereConditions: any[] = [{ userId: user.id }];
    if (user.companyId) {
      whereConditions.push({ companyId: user.companyId, referenceId: { startsWith: 'feed:' } });
    } else {
      whereConditions.push({ referenceId: { startsWith: 'feed:' } });
    }

    const notifications = await this.prisma.notification.findMany({
      where: {
        OR: whereConditions,
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    // Deduplicate feeds by title + message to avoid multi-user duplicate feed rows
    const seen = new Set<string>();
    const uniqueNotifs: typeof notifications = [];
    for (const n of notifications) {
      const key = `${n.title}|${n.message}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueNotifs.push(n);
      }
    }

    return uniqueNotifs.map((n) => {
      let feedType: string = 'system';
      let expiresAt: string | null = null;

      if (n.referenceId && n.referenceId.startsWith('feed:')) {
        const parts = n.referenceId.split(':');
        feedType = parts[1] || 'system';
        if (parts.length > 2) {
          expiresAt = parts.slice(2).join(':');
        }
      } else {
        switch (n.type) {
          case NotificationType.CIRCULAR:
            feedType = 'announcement';
            break;
          case NotificationType.ATTENDANCE:
            feedType = 'alert';
            break;
          case NotificationType.LEAVE:
          case NotificationType.PAYROLL:
            feedType = 'info';
            break;
          default:
            feedType = 'system';
        }
      }

      return {
        id: n.id,
        type: feedType,
        title: n.title,
        message: n.message,
        is_read: n.isRead,
        created_at: n.createdAt.toISOString(),
        expires_at: expiresAt,
      };
    });
  }

  private assertHrOrSuperAdmin(user: AuthenticatedUser) {
    const isSuperAdmin = Boolean(user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN'));
    const isHr = Boolean(
      isSuperAdmin ||
        user.roles?.includes('HR_ADMIN') ||
        user.roles?.includes('HR_MANAGER'),
    );
    if (!isHr) {
      throw new ForbiddenException('Only HR admins can manage company announcements and thought of the day');
    }
    return isSuperAdmin;
  }

  async postFeed(dto: CreateFeedDto, user: AuthenticatedUser) {
    const isSuperAdmin = this.assertHrOrSuperAdmin(user);
    if (!dto.title?.trim() || !dto.message?.trim()) {
      throw new BadRequestException('Title and message are required');
    }

    const companyId = isSuperAdmin ? user.activeCompanyId || user.companyId || null : user.companyId;
    if (!isSuperAdmin && !companyId) {
      throw new BadRequestException('Company context required to post feed');
    }

    const users = await this.prisma.user.findMany({
      where: {
        status: 'ACTIVE',
        ...(companyId ? { companyId } : {}),
      },
      select: { id: true },
    });

    const refId = `feed:${dto.type || 'announcement'}${dto.expires_at ? ':' + dto.expires_at : ''}`;
    const mappedType = dto.type === 'alert' ? NotificationType.SYSTEM : NotificationType.CIRCULAR;

    // Create notifications in bulk (prevents sequential N+1 transaction timeouts)
    let createdCount = 0;
    const rows = users.map((u) => ({
      userId: u.id,
      companyId: companyId || null,
      title: dto.title,
      message: dto.message,
      type: mappedType,
      referenceId: refId,
    }));

    if (rows.length > 0) {
      for (let i = 0; i < rows.length; i += 500) {
        const res = await this.prisma.notification.createMany({
          data: rows.slice(i, i + 500),
        });
        createdCount += res.count;
      }
    }

    const firstCreated =
      rows.length > 0
        ? await this.prisma.notification.findFirst({
            where: { companyId: companyId || null, referenceId: refId, title: dto.title },
            orderBy: { createdAt: 'desc' },
            select: { id: true },
          })
        : null;

    if (this.trackingGateway) {
      try {
        const payload = {
          id: firstCreated?.id || 'created',
          type: dto.type,
          title: dto.title,
          message: dto.message,
          created_at: new Date().toISOString(),
        };
        if (companyId) {
          this.trackingGateway.server?.to(`company:${companyId}`).to('hr:super_admin').emit('feed:new_post', payload);
          this.trackingGateway.server?.to(`company:${companyId}`).to('hr:super_admin').emit('notification:new', payload);
        } else {
          this.trackingGateway.server?.to('hr:super_admin').emit('feed:new_post', payload);
          this.trackingGateway.server?.to('hr:super_admin').emit('notification:new', payload);
        }
      } catch (_) {}
    }

    return {
      success: true,
      count: createdCount,
      item: {
        id: firstCreated?.id || 'created',
        type: dto.type,
        title: dto.title,
        message: dto.message,
        created_at: new Date().toISOString(),
      },
    };
  }

  async deleteFeedItem(id: string, user: AuthenticatedUser) {
    const isSuperAdmin = this.assertHrOrSuperAdmin(user);
    const notif = await this.prisma.notification.findUnique({ where: { id } });
    if (!notif) {
      throw new NotFoundException('Announcement or feed item not found');
    }
    if (!isSuperAdmin && notif.companyId !== user.companyId) {
      throw new ForbiddenException('Cannot delete announcement from another company');
    }
    if (!notif.referenceId || !notif.referenceId.startsWith('feed:')) {
      throw new BadRequestException('Only feed announcements, alerts, or greetings can be deleted via this endpoint');
    }

    const deletedCount = await this.prisma.$transaction(async (tx) => {
      const res = await tx.notification.deleteMany({
        where: {
          companyId: notif.companyId,
          title: notif.title,
          message: notif.message,
          referenceId: notif.referenceId,
          createdAt: {
            gte: new Date(notif.createdAt.getTime() - 10000),
            lte: new Date(notif.createdAt.getTime() + 10000),
          },
        },
      });
      const count = res.count;

      await tx.auditLog?.create?.({
        data: {
          companyId: notif.companyId,
          actorId: user.id,
          actorEmail: user.email,
          action: 'FEED_ITEM_DELETED',
          entityName: 'Notification',
          entityId: id,
          beforeJson: JSON.stringify({
            id: notif.id,
            title: notif.title,
            referenceId: notif.referenceId,
          }),
          reason: 'HR deleted feed announcement/birthday/alert broadcast',
        },
      });
      return count;
    });

    if (this.trackingGateway) {
      try {
        if (notif.companyId) {
          this.trackingGateway.server
            ?.to(`company:${notif.companyId}`)
            .to('hr:super_admin')
            .emit('feed:deleted', { id });
        } else {
          this.trackingGateway.server?.to('hr:super_admin').emit('feed:deleted', { id });
        }
      } catch (_) {}
    }

    return { success: true, deletedId: id, deletedCount };
  }

  async getBirthdays(user: AuthenticatedUser) {
    const employees = await this.prisma.employee.findMany({
      where: {
        companyId: user.companyId || undefined,
        employmentStatus: { in: ['FULL_TIME', 'PROBATION', 'CONTRACT'] },
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        dateOfBirth: true,
      },
    });

    const today = new Date();
    const currentMonth = today.getMonth();
    const currentDay = today.getDate();

    const upcomingList: any[] = [];

    for (const emp of employees) {
      if (!emp.dateOfBirth) continue;
      const dob = new Date(emp.dateOfBirth);
      const bMonth = dob.getMonth();
      const bDay = dob.getDate();

      // Check if birthday in current year is coming up in next 30 days
      const bDateThisYear = new Date(today.getFullYear(), bMonth, bDay);
      if (bDateThisYear < new Date(today.getFullYear(), currentMonth, currentDay)) {
        bDateThisYear.setFullYear(today.getFullYear() + 1);
      }

      const diffTime = bDateThisYear.getTime() - today.getTime();
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));

      if (diffDays >= 0 && diffDays <= 30) {
        upcomingList.push({
          employee_id: emp.id,
          employee_name: `${emp.firstName} ${emp.lastName}`.trim(),
          is_today: diffDays === 0,
          days_until: diffDays,
        });
      }
    }

    upcomingList.sort((a, b) => a.days_until - b.days_until);
    return upcomingList;
  }

  async getThought(user: AuthenticatedUser) {
    let setting = await this.prisma.applicationSetting.findFirst({
      where: {
        key: 'thought_of_the_day',
        companyId: user.companyId || null,
      },
    });

    if (!setting) {
      // Only fall back to global un-scoped default (never another tenant's setting)
      setting = await this.prisma.applicationSetting.findFirst({
        where: {
          key: 'thought_of_the_day',
          companyId: null,
        },
      });
    }

    if (!setting) return null;

    try {
      const parsed = JSON.parse(setting.value);
      if (parsed && typeof parsed === 'object') {
        const { updatedBy: _ub, ...publicThought } = parsed;
        return publicThought;
      }
      return parsed;
    } catch {
      return { thought: setting.value, author: null, date: null };
    }
  }

  async saveThought(dto: SaveThoughtDto, user: AuthenticatedUser) {
    const isSuperAdmin = this.assertHrOrSuperAdmin(user);
    if (!dto.thought?.trim()) {
      throw new BadRequestException('Thought text is required');
    }

    const companyId = isSuperAdmin
      ? user.activeCompanyId || user.companyId || null
      : user.companyId || null;
    const existing = await this.prisma.applicationSetting.findFirst({
      where: {
        key: 'thought_of_the_day',
        companyId,
      },
    });

    const val = JSON.stringify({
      thought: dto.thought,
      author: dto.author || null,
      date: dto.date || new Date().toISOString().split('T')[0],
      updatedBy: user.email,
    });

    if (existing) {
      await this.prisma.applicationSetting.update({
        where: { id: existing.id },
        data: { value: val },
      });
    } else {
      await this.prisma.applicationSetting.create({
        data: {
          key: 'thought_of_the_day',
          value: val,
          companyId,
          description: 'Daily inspirational thought of the day',
        },
      });
    }

    if (this.trackingGateway) {
      try {
        const thoughtPayload = {
          thought: dto.thought,
          author: dto.author || null,
          date: dto.date || new Date().toISOString().split('T')[0],
        };
        if (companyId) {
          this.trackingGateway.server?.to(`company:${companyId}`).to('hr:super_admin').emit('thought:update', thoughtPayload);
        } else {
          this.trackingGateway.server?.to('hr:super_admin').emit('thought:update', thoughtPayload);
        }
      } catch (_) {}
    }

    return {
      success: true,
      thought: dto.thought,
      author: dto.author,
      date: dto.date,
    };
  }

  async deleteThought(user: AuthenticatedUser) {
    const isSuperAdmin = this.assertHrOrSuperAdmin(user);
    const companyId = isSuperAdmin
      ? user.activeCompanyId || user.companyId || null
      : user.companyId || null;

    const deleted = await this.prisma.applicationSetting.deleteMany({
      where: {
        key: 'thought_of_the_day',
        companyId,
      },
    });

    await this.prisma.auditLog?.create?.({
      data: {
        companyId,
        actorId: user.id,
        actorEmail: user.email,
        action: 'THOUGHT_DELETED',
        entityName: 'ApplicationSetting',
        entityId: 'thought_of_the_day',
        reason: 'HR cleared Thought of the Day',
      },
    });

    if (this.trackingGateway) {
      try {
        if (companyId) {
          this.trackingGateway.server
            ?.to(`company:${companyId}`)
            .to('hr:super_admin')
            .emit('thought:update', null);
        } else {
          this.trackingGateway.server?.to('hr:super_admin').emit('thought:update', null);
        }
      } catch (_) {}
    }

    return { success: true, deletedCount: deleted.count };
  }

  async markAsRead(id: string, user: AuthenticatedUser) {
    const notif = await this.prisma.notification.findUnique({ where: { id } });
    if (!notif || notif.userId !== user.id) {
      throw new NotFoundException('Notification not found');
    }

    return this.prisma.notification.update({
      where: { id },
      data: { isRead: true, readAt: new Date() },
    });
  }

  async markAllAsRead(user: AuthenticatedUser) {
    return this.prisma.notification.updateMany({
      where: { userId: user.id, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
  }

  async getUnreadCount(user: AuthenticatedUser) {
    const count = await this.prisma.notification.count({
      where: { userId: user.id, isRead: false },
    });
    return { unreadCount: count };
  }
}
