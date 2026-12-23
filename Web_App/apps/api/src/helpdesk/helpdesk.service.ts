import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreateTicketDto,
  AddTicketMessageDto,
  UpdateTicketStatusDto,
} from './dto/helpdesk.dto';
import { AuthenticatedUser } from '../common/decorators/current-user.decorator';
import { TicketStatus } from '@prisma/client';
import * as crypto from 'crypto';

@Injectable()
export class HelpdeskService {
  constructor(private prisma: PrismaService) {}

  async createTicket(dto: CreateTicketDto, user: AuthenticatedUser) {
    if (!user.employeeId) {
      throw new BadRequestException('Employee profile required');
    }

    const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    const ticketNumber = `TICK-${new Date().getFullYear()}-${suffix}`;

    return this.prisma.helpdeskTicket.create({
      data: {
        ticketNumber,
        employeeId: user.employeeId,
        companyId: user.companyId!,
        category: dto.category,
        priority: dto.priority || 'MEDIUM',
        subject: dto.subject,
        description: dto.description,
        status: TicketStatus.OPEN,
      },
    });
  }

  async findAll(user: AuthenticatedUser, companyIdQuery?: string) {
    const isHrOrAdmin =
      user.isSuperAdmin ||
      user.roles.includes('SUPER_ADMIN') ||
      user.roles.includes('HR_ADMIN') ||
      user.roles.includes('HR_MANAGER');

    const where: any = {};

    if (!isHrOrAdmin) {
      if (!user.employeeId) {
        return [];
      }
      // Regular employee: only their own tickets
      where.employeeId = user.employeeId;
    } else {
      const targetCompanyId =
        companyIdQuery ||
        user.activeCompanyId ||
        (user.isSuperAdmin ? undefined : user.companyId);
      if (targetCompanyId) {
        where.companyId = targetCompanyId;
      }
    }

    return this.prisma.helpdeskTicket.findMany({
      where,
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
          },
        },
        _count: {
          select: { messages: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async findOne(id: string, user: AuthenticatedUser) {
    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    const isHrOrAdmin =
      isSuperAdmin ||
      user.roles.includes('HR_ADMIN') ||
      user.roles.includes('HR_MANAGER');

    const ticket = await this.prisma.helpdeskTicket.findUnique({
      where: { id },
      include: {
        employee: {
          select: {
            id: true,
            userId: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            email: true,
            companyId: true,
          },
        },
        assignedTo: {
          select: {
            id: true,
            email: true,
          },
        },
        messages: {
          where: !isHrOrAdmin ? { isInternal: false } : undefined,
          include: {
            sender: {
              select: {
                id: true,
                email: true,
                employee: {
                  select: { firstName: true, lastName: true },
                },
              },
            },
          },
          orderBy: { createdAt: 'asc' },
          take: 200,
        },
      },
    });

    if (!ticket) {
      throw new NotFoundException('Ticket not found');
    }

    if (!isSuperAdmin && ticket.companyId !== user.companyId) {
      throw new ForbiddenException('You do not have access to another company ticket');
    }

    if (!isHrOrAdmin && ticket.employeeId !== user.employeeId) {
      throw new ForbiddenException('You do not have access to this ticket');
    }

    return ticket;
  }

  async addMessage(id: string, dto: AddTicketMessageDto, user: AuthenticatedUser) {
    const ticket = await this.prisma.helpdeskTicket.findUnique({ where: { id } });
    if (!ticket) {
      throw new NotFoundException('Ticket not found');
    }

    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    if (!isSuperAdmin && ticket.companyId !== user.companyId) {
      throw new ForbiddenException('Cannot comment on a ticket from another company');
    }

    const isHrOrAdmin =
      isSuperAdmin ||
      user.roles.includes('HR_ADMIN') ||
      user.roles.includes('HR_MANAGER');

    if (!isHrOrAdmin && ticket.employeeId !== user.employeeId) {
      throw new ForbiddenException('You do not have access to this ticket');
    }

    return this.prisma.helpdeskMessage.create({
      data: {
        ticketId: id,
        senderId: user.id,
        message: dto.message,
      },
    });
  }

  async updateStatus(id: string, dto: UpdateTicketStatusDto, user: AuthenticatedUser) {
    const ticket = await this.prisma.helpdeskTicket.findUnique({ where: { id } });
    if (!ticket) {
      throw new NotFoundException('Ticket not found');
    }

    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    if (!isSuperAdmin && user.companyId !== ticket.companyId) {
      throw new ForbiddenException('Cannot modify ticket from another company');
    }

    return this.prisma.helpdeskTicket.update({
      where: { id },
      data: {
        status: dto.status,
        resolutionNotes: dto.resolutionNotes,
        resolvedAt: dto.status === TicketStatus.RESOLVED ? new Date() : null,
      },
    });
  }
}
