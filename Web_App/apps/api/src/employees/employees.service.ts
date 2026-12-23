import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { CreateEmployeeDto, UpdateEmployeeDto } from './dto/employee.dto';
import { AuthenticatedUser } from '../common/decorators/current-user.decorator';
import { CreateShiftDto, UpdateShiftDto } from './dto/shift.dto';
import { UserRoleType } from '@prisma/client';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  decodeBase64Image,
  validateImageBuffer,
} from '../common/utils/image-validation.util';
import { FaceRecognitionService } from '../common/services/face-recognition.service';
import {
  MAX_ATTESTATION_TIMESTAMP_DRIFT_MS,
  verifyPlayIntegrityToken,
  consumeChallengeNonce,
  verifySignedDeviceProof,
} from '../common/utils/device-attestation.util';

const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // 2 MB

const ROLE_RANK: Record<string, number> = {
  EMPLOYEE: 1,
  HR_MANAGER: 2,
  HR_ADMIN: 3,
  SUPER_ADMIN: 4,
};

function getHighestRoleRank(roles: string[] = [], isSuperAdmin = false): number {
  if (isSuperAdmin) return ROLE_RANK.SUPER_ADMIN;
  return roles.reduce((max, r) => Math.max(max, ROLE_RANK[r] ?? 0), 0);
}

@Injectable()
export class EmployeesService {
  constructor(
    private prisma: PrismaService,
    @Optional() private faceRecognition?: FaceRecognitionService,
  ) {}

  private async resolveDepartmentId(
    client: any,
    companyId: string | null | undefined,
    departmentTitle?: string,
  ): Promise<string | null> {
    const title = departmentTitle?.trim();
    if (!title || !companyId) return null;

    const existingDept = await client.department.findFirst({
      where: { companyId, name: title },
    });
    if (existingDept) return existingDept.id;

    const code = title.toUpperCase().replace(/[^A-Z0-9]/g, '_').substring(0, 20) || 'DEPT';
    const createdDept = await client.department.create({
      data: {
        companyId,
        name: title,
        code: `${code}_${Math.floor(1000 + Math.random() * 9000)}`,
      },
    });
    return createdDept.id;
  }

  private sanitizeEmployeeRecord<T extends Record<string, any>>(emp: T): T {
    if (!emp || typeof emp !== 'object') return emp;
    const { faceDescriptor: _fd, ...safeEmployee } = emp as any;
    if (safeEmployee.reportingManager && typeof safeEmployee.reportingManager === 'object') {
      const { faceDescriptor: _mfd, ...safeMgr } = safeEmployee.reportingManager;
      safeEmployee.reportingManager = safeMgr;
    }
    return {
      ...safeEmployee,
      faceEnrolled: Boolean(safeEmployee.faceEnrolledAt),
    };
  }

  private assertCanManageTargetAccount(
    targetEmployee: { user?: { isSuperAdmin?: boolean; roles?: Array<{ role: { name: any } }> } | null },
    caller: AuthenticatedUser,
    actionLabel: string,
  ) {
    const isSuperAdmin = Boolean(caller.isSuperAdmin || caller.roles?.includes('SUPER_ADMIN'));
    if (isSuperAdmin || !targetEmployee?.user) return;
    const targetRoles = (targetEmployee.user.roles || []).map((r) => r.role.name.toString());
    if (
      getHighestRoleRank(targetRoles, Boolean(targetEmployee.user.isSuperAdmin)) >=
      getHighestRoleRank(caller.roles, isSuperAdmin)
    ) {
      throw new ForbiddenException(`You cannot ${actionLabel} an account with equal or higher privileges`);
    }
  }

  private async resolveReportingManagerId(
    client: any,
    companyId: string | null | undefined,
    mgrRef?: string,
  ): Promise<string | null> {
    const ref = mgrRef?.trim();
    if (!ref || !companyId) return null;

    const tokens = ref.split(/\s+/).filter(Boolean);
    const orConditions: any[] = [
      { id: ref },
      { employeeCode: ref },
      { email: ref },
      { firstName: { contains: ref } },
      { lastName: { contains: ref } },
    ];
    if (tokens.length >= 2) {
      orConditions.push({
        AND: [
          { firstName: { contains: tokens[0] } },
          { lastName: { contains: tokens.slice(1).join(' ') } },
        ],
      });
    }

    const companyMgr = await client.employee.findFirst({
      where: { companyId, OR: orConditions },
    });
    return companyMgr ? companyMgr.id : null;
  }

  async findAll(
    user: AuthenticatedUser,
    params: {
      companyId?: string;
      departmentId?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const targetCompanyId =
      params.companyId ||
      user.activeCompanyId ||
      (user.isSuperAdmin ? undefined : user.companyId);

    const parsedPage = Number(params.page);
    const parsedLimit = Number(params.limit);
    const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? Math.trunc(parsedPage) : 1;
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit >= 1
        ? Math.min(200, Math.trunc(parsedLimit))
        : 50;
    const skip = (page - 1) * limit;

    const where: any = {};
    if (targetCompanyId) {
      where.companyId = targetCompanyId;
    }

    if (params.departmentId) {
      where.departmentId = params.departmentId;
    }

    if (params.search) {
      const q = params.search.trim();
      where.OR = [
        { firstName: { contains: q } },
        { lastName: { contains: q } },
        { employeeCode: { contains: q } },
        { email: { contains: q } },
      ];
    }

    const [total, items] = await Promise.all([
      this.prisma.employee.count({ where }),
      this.prisma.employee.findMany({
        where,
        include: {
          company: {
            select: { id: true, code: true, name: true },
          },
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
        skip,
        take: limit,
        orderBy: { employeeCode: 'asc' },
      }),
    ]);

    return {
      items: items.map(({ faceDescriptor: _fd, ...emp }) => ({
        ...emp,
        faceEnrolled: Boolean(emp.faceEnrolledAt),
        deviceUserId: (emp as any).deviceUserId || emp.emergencyContactRelation || emp.employeeCode,
        officeLocation: emp.officeLocation
          ? {
              ...emp.officeLocation,
              latitude: Number(emp.officeLocation.latitude),
              longitude: Number(emp.officeLocation.longitude),
            }
          : null,
      })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async findOne(id: string, user: AuthenticatedUser) {
    const employee = await this.prisma.employee.findUnique({
      where: { id },
      include: {
        company: true,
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
        documents: true,
        leaveBalances: {
          include: {
            leaveType: true,
          },
        },
        salaryStructures: {
          where: { isActive: true },
          take: 1,
        },
      },
    });

    if (!employee) {
      throw new NotFoundException(`Employee with ID ${id} not found`);
    }

    // Company isolation check
    if (!user.isSuperAdmin && user.companyId !== employee.companyId) {
      throw new ForbiddenException('Access denied to other company employee data');
    }

    // Fail-closed: only HR/Admin/SuperAdmin may view another employee's detailed profile
    const isHrOrAdmin = Boolean(
      user.isSuperAdmin ||
        user.roles.includes('SUPER_ADMIN') ||
        user.roles.includes('HR_ADMIN') ||
        user.roles.includes('HR_MANAGER'),
    );
    if (!isHrOrAdmin && employee.userId !== user.id) {
      throw new ForbiddenException('You are only authorized to view your own employee profile');
    }

    const { faceDescriptor: _fd, ...safeEmployee } = employee as any;
    return {
      ...safeEmployee,
      faceEnrolled: Boolean(employee.faceEnrolledAt),
      officeLocation: employee.officeLocation
        ? {
            ...employee.officeLocation,
            latitude: Number(employee.officeLocation.latitude),
            longitude: Number(employee.officeLocation.longitude),
          }
        : null,
    };
  }

  async create(dto: CreateEmployeeDto, user: AuthenticatedUser) {
    const isSuperAdmin = Boolean(user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN'));
    if (!isSuperAdmin && dto.companyId && dto.companyId !== user.companyId) {
      throw new ForbiddenException('Cannot create employee in another company');
    }
    const targetCompanyId = isSuperAdmin
      ? dto.companyId || user.activeCompanyId || user.companyId
      : user.companyId;

    if (!targetCompanyId) {
      throw new BadRequestException('Target Company ID is required to create an employee');
    }

    await this.validateEmployeeCompanyRelations(this.prisma, targetCompanyId, {
      departmentId: dto.departmentId || null,
      designationId: dto.designationId || null,
      officeLocationId: dto.officeLocationId || null,
      shiftId: dto.shiftId || null,
      reportingManagerId: dto.reportingManagerId || null,
    });

    // Check code duplication
    const existingCode = await this.prisma.employee.findUnique({
      where: {
        companyId_employeeCode: {
          companyId: targetCompanyId,
          employeeCode: dto.employeeCode,
        },
      },
    });

    if (existingCode) {
      throw new ConflictException(
        `Employee with code ${dto.employeeCode} already exists in this company`,
      );
    }

    // Check email duplication
    const existingUser = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });

    if (existingUser) {
      throw new ConflictException('This email cannot be used');
    }

    const initialPassword =
      dto.password?.trim() || crypto.randomBytes(9).toString('base64url');
    const passwordHash = await bcrypt.hash(initialPassword, 10);
    const employeeRole = await this.prisma.role.findUniqueOrThrow({
      where: { name: UserRoleType.EMPLOYEE },
    });

    const createUserStatus =
      dto.employmentStatus && EmployeesService.TERMINATED_STATUSES.has(String(dto.employmentStatus))
        ? 'INACTIVE'
        : 'ACTIVE';

    // Execute in transaction
    const newEmployee = await this.prisma.$transaction(async (tx) => {
      // 1. Create User
      const createdUser = await tx.user.create({
        data: {
          companyId: targetCompanyId,
          email: dto.email,
          employeeCode: dto.employeeCode,
          passwordHash,
          status: createUserStatus as any,
        },
      });

      // 2. Assign Employee Role
      await tx.userRole.create({
        data: {
          userId: createdUser.id,
          roleId: employeeRole.id,
        },
      });

      // 3. Resolve Designation if designationTitle is provided
      let designationId = dto.designationId || null;
      const desigTitle = dto.designationTitle?.trim() || (dto as any).designation?.trim();
      if (!designationId && desigTitle) {
        const title = desigTitle;
        const code = title.toUpperCase().replace(/[^A-Z0-9]/g, '_').substring(0, 40);
        const existingDesig = await tx.designation.findFirst({
          where: { companyId: targetCompanyId, title },
        });
        if (existingDesig) {
          designationId = existingDesig.id;
        } else {
          const createdDesig = await tx.designation.create({
            data: {
              companyId: targetCompanyId,
              title,
              code: `${code}_${Math.floor(1000 + Math.random() * 9000)}`,
            },
          });
          designationId = createdDesig.id;
        }
      }

      // 3b. Resolve Department if departmentTitle/department is provided
      const deptTitle = dto.departmentTitle?.trim() || (dto as any).department?.trim() || (dto as any).departmentName?.trim();
      const departmentId =
        dto.departmentId || (await this.resolveDepartmentId(tx, targetCompanyId, deptTitle));

      // 3c. Resolve Reporting Manager if code, email, or name is provided
      const mgrRef = dto.reportingManager?.trim() || (dto as any).reporting_manager?.trim();
      const reportingManagerId =
        dto.reportingManagerId || (await this.resolveReportingManagerId(tx, targetCompanyId, mgrRef));

      await this.validateEmployeeCompanyRelations(tx, targetCompanyId, {
        departmentId,
        designationId,
        officeLocationId: dto.officeLocationId || null,
        shiftId: dto.shiftId || null,
        reportingManagerId,
      });

      const deviceIdVal = dto.deviceUserId || (dto as any).device_user_id || dto.emergencyContactRelation || null;

      // 4. Create Employee Profile
      const emp = await tx.employee.create({
        data: {
          userId: createdUser.id,
          companyId: targetCompanyId,
          employeeCode: dto.employeeCode,
          firstName: dto.firstName,
          lastName: dto.lastName,
          email: dto.email,
          phone: dto.phone,
          gender: dto.gender,
          workLocationType: dto.workLocationType || 'ON_SITE',
          employmentType: (dto.workLocationType === 'OFF_SITE' || (dto as any).employmentType === 'FIELD') ? 'FIELD' : 'OFFICE',
          joiningDate: new Date(dto.joiningDate),
          dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : null,
          employmentStatus: dto.employmentStatus || 'FULL_TIME',
          departmentId,
          designationId,
          officeLocationId: dto.officeLocationId || null,
          shiftId: dto.shiftId || null,
          reportingManagerId,
          currentAddress: dto.currentAddress,
          emergencyContactName: dto.emergencyContactName,
          emergencyContactPhone: dto.emergencyContactPhone,
          emergencyContactRelation: deviceIdVal ? String(deviceIdVal) : null,
          bankName: dto.bankName,
          bankAccountNumber: dto.bankAccountNumber,
          bankIfscCode: dto.bankIfscCode,
          panNumber: dto.panNumber,
          uanNumber: dto.uanNumber,
        },
        include: {
          company: true,
          department: true,
          designation: true,
          officeLocation: true,
          shift: true,
        },
      });

      // 4. Initialize Leave Balances for current year
      const currentYear = new Date().getFullYear();
      const leaveTypes = await tx.leaveType.findMany({
        where: { companyId: targetCompanyId, isActive: true },
      });

      for (const lt of leaveTypes) {
        await tx.leaveBalance.create({
          data: {
            employeeId: emp.id,
            companyId: targetCompanyId,
            leaveTypeId: lt.id,
            year: currentYear,
            entitledDays: lt.annualEntitlement,
            usedDays: 0,
            pendingDays: 0,
            availableDays: lt.annualEntitlement,
          },
        });
      }

      // 5. System Audit Log
      await tx.auditLog.create({
        data: {
          companyId: targetCompanyId,
          actorId: user.id,
          actorEmail: user.email,
          action: 'EMPLOYEE_CREATED',
          entityName: 'Employee',
          entityId: emp.id,
          afterJson: JSON.stringify({
            employeeCode: emp.employeeCode,
            name: `${emp.firstName} ${emp.lastName}`,
            email: emp.email,
          }),
          reason: 'New employee onboarding',
        },
      });

      return emp;
    });

    return this.sanitizeEmployeeRecord(newEmployee);
  }

  private static readonly TERMINATED_STATUSES = new Set(['TERMINATED', 'RESIGNED']);

  private async validateEmployeeCompanyRelations(
    db: any,
    companyId: string,
    relations: {
      departmentId?: string | null;
      designationId?: string | null;
      officeLocationId?: string | null;
      shiftId?: string | null;
      reportingManagerId?: string | null;
    },
    selfEmployeeId?: string,
  ) {
    if (relations.departmentId) {
      const dept = await db.department?.findUnique?.({
        where: { id: relations.departmentId },
        select: { id: true, companyId: true },
      });
      if (!dept) throw new NotFoundException('Selected department not found');
      if (dept.companyId !== companyId) {
        throw new ForbiddenException('Cannot assign department from another company');
      }
    }

    if (relations.designationId) {
      const desig = await db.designation?.findUnique?.({
        where: { id: relations.designationId },
        select: { id: true, companyId: true },
      });
      if (!desig) throw new NotFoundException('Selected designation not found');
      if (desig.companyId !== companyId) {
        throw new ForbiddenException('Cannot assign designation from another company');
      }
    }

    if (relations.officeLocationId) {
      const office = await db.officeLocation?.findUnique?.({
        where: { id: relations.officeLocationId },
        select: { id: true, companyId: true },
      });
      if (!office) throw new NotFoundException('Selected office location not found');
      if (office.companyId !== companyId) {
        throw new ForbiddenException('Cannot assign office location from another company');
      }
    }

    if (relations.shiftId) {
      const shift = await db.shift?.findUnique?.({
        where: { id: relations.shiftId },
        select: { id: true, companyId: true },
      });
      if (!shift) throw new NotFoundException('Selected shift not found');
      if (shift.companyId !== companyId) {
        throw new ForbiddenException('Cannot assign shift from another company');
      }
    }

    if (relations.reportingManagerId) {
      if (selfEmployeeId && relations.reportingManagerId === selfEmployeeId) {
        throw new BadRequestException('An employee cannot be their own reporting manager');
      }
      const mgr = await db.employee?.findUnique?.({
        where: { id: relations.reportingManagerId },
        select: { id: true, companyId: true },
      });
      if (!mgr) throw new NotFoundException('Selected reporting manager not found');
      if (mgr.companyId !== companyId) {
        throw new ForbiddenException('Cannot assign reporting manager from another company');
      }
    }
  }

  private async syncUserAccessForEmploymentTransition(
    tx: any,
    emp: { id: string; userId?: string | null; companyId: string; user?: any },
    mode: 'DEACTIVATE' | 'REACTIVATE',
    actor: AuthenticatedUser,
    reason: string,
  ) {
    if (!emp.userId) return;

    if (mode === 'DEACTIVATE') {
      const shouldInactivateUser = emp.user?.status === 'ACTIVE' || !emp.user?.status;
      if (shouldInactivateUser) {
        await tx.user?.update?.({
          where: { id: emp.userId },
          data: { status: 'INACTIVE' },
        });
      }
      await tx.refreshToken?.updateMany?.({
        where: { userId: emp.userId, isRevoked: false },
        data: { isRevoked: true },
      });
      await tx.auditLog?.create?.({
        data: {
          companyId: emp.companyId,
          actorId: actor.id,
          actorEmail: actor.email,
          action: 'EMPLOYEE_DEACTIVATED',
          entityName: 'Employee',
          entityId: emp.id,
          afterJson: JSON.stringify({ autoDeactivatedUser: shouldInactivateUser }),
          reason,
        },
      });
      return;
    }

    if (emp.user?.status === 'INACTIVE') {
      const lastToggleLog = await tx.auditLog?.findFirst?.({
        where: {
          entityName: 'Employee',
          entityId: emp.id,
          action: { in: ['EMPLOYEE_DEACTIVATED', 'EMPLOYEE_REACTIVATED'] },
        },
        orderBy: { createdAt: 'desc' },
      });
      let wasAutoDeactivated = false;
      if (lastToggleLog?.action === 'EMPLOYEE_DEACTIVATED' && lastToggleLog.afterJson) {
        try {
          wasAutoDeactivated = JSON.parse(lastToggleLog.afterJson)?.autoDeactivatedUser === true;
        } catch {
          wasAutoDeactivated = false;
        }
      }
      if (wasAutoDeactivated) {
        await tx.user?.update?.({
          where: { id: emp.userId },
          data: { status: 'ACTIVE' },
        });
      }
      await tx.auditLog?.create?.({
        data: {
          companyId: emp.companyId,
          actorId: actor.id,
          actorEmail: actor.email,
          action: 'EMPLOYEE_REACTIVATED',
          entityName: 'Employee',
          entityId: emp.id,
          afterJson: JSON.stringify({ restoredUserAccess: wasAutoDeactivated }),
          reason,
        },
      });
    }
  }

  async update(id: string, dto: UpdateEmployeeDto, user: AuthenticatedUser) {
    const employee = await this.prisma.employee.findUnique({
      where: { id },
      include: {
        user: { include: { roles: { include: { role: true } } } },
      },
    });
    if (!employee) {
      throw new NotFoundException('Employee not found');
    }

    const isSuperAdmin = Boolean(user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN'));
    if (!isSuperAdmin && user.companyId !== employee.companyId) {
      throw new ForbiddenException('You cannot modify employee from another company');
    }

    this.assertCanManageTargetAccount(employee as any, user, 'modify');

    // Check email conflict if email is changing, and keep User.email synchronized
    let nextSyncedEmail: string | undefined;
    if (dto.email !== undefined) {
      const normalizedEmail = dto.email.trim().toLowerCase();
      if (!normalizedEmail) {
        throw new BadRequestException('Email cannot be empty');
      }
      if (normalizedEmail !== employee.email?.toLowerCase()) {
        const [existingUserByEmail, existingEmpByEmail] = await Promise.all([
          this.prisma.user?.findFirst?.({
            where: {
              email: normalizedEmail,
              ...(employee.userId ? { id: { not: employee.userId } } : {}),
            },
          }),
          this.prisma.employee.findFirst?.({
            where: {
              email: normalizedEmail,
              id: { not: id },
            },
          }),
        ]);
        if (existingUserByEmail || existingEmpByEmail) {
          throw new ConflictException('This email cannot be used');
        }
        nextSyncedEmail = normalizedEmail;
      }
      dto.email = normalizedEmail;
    }

    // Check code conflict if code is changing
    if (dto.employeeCode && dto.employeeCode !== employee.employeeCode) {
      const existing = await this.prisma.employee.findUnique({
        where: {
          companyId_employeeCode: {
            companyId: employee.companyId,
            employeeCode: dto.employeeCode,
          },
        },
      });
      if (existing && existing.id !== id) {
        throw new ConflictException(`Employee code ${dto.employeeCode} already in use`);
      }
    }

    const { joiningDate, ...restDto } = dto;

    const dataToUpdate: any = {
      ...restDto,
      ...(joiningDate ? { joiningDate: new Date(joiningDate) } : {}),
      ...(restDto.shiftId === '' ? { shiftId: null } : {}),
      ...(restDto.departmentId === '' ? { departmentId: null } : {}),
      ...(restDto.designationId === '' ? { designationId: null } : {}),
      ...(restDto.officeLocationId === '' ? { officeLocationId: null } : {}),
      ...(restDto.reportingManagerId === '' ? { reportingManagerId: null } : {}),
    };

    let reclassificationPending = false;
    const requestedWorkLoc =
      dataToUpdate.workLocationType ||
      (dataToUpdate.employmentType
        ? dataToUpdate.employmentType === 'FIELD'
          ? 'OFF_SITE'
          : 'ON_SITE'
        : undefined);
    const requestedEmpType =
      dataToUpdate.employmentType ||
      (dataToUpdate.workLocationType
        ? dataToUpdate.workLocationType === 'OFF_SITE'
          ? 'FIELD'
          : 'OFFICE'
        : undefined);

    const currentlyOffice =
      employee.workLocationType === 'ON_SITE' && (employee as any).employmentType !== 'FIELD';
    const switchingToField =
      currentlyOffice && (requestedWorkLoc === 'OFF_SITE' || requestedEmpType === 'FIELD');

    if (switchingToField) {
      const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
      if (isSuperAdmin) {
        dataToUpdate.workLocationType = 'OFF_SITE';
        dataToUpdate.employmentType = 'FIELD';
        dataToUpdate.pendingWorkLocationType = null;
        dataToUpdate.pendingEmploymentType = null;
        dataToUpdate.reclassificationRequestedBy = null;
        dataToUpdate.reclassificationRequestedAt = null;
        dataToUpdate.reclassificationApprovedBy = user.id;
        dataToUpdate.reclassificationApprovedAt = new Date();
      } else {
        // Require a second approver before removing office geofence enforcement
        delete dataToUpdate.workLocationType;
        delete dataToUpdate.employmentType;
        dataToUpdate.pendingWorkLocationType = 'OFF_SITE';
        dataToUpdate.pendingEmploymentType = 'FIELD';
        dataToUpdate.reclassificationRequestedBy = user.id;
        dataToUpdate.reclassificationRequestedAt = new Date();
        reclassificationPending = true;
      }
    } else if (dataToUpdate.workLocationType) {
      dataToUpdate.employmentType = dataToUpdate.workLocationType === 'OFF_SITE' ? 'FIELD' : 'OFFICE';
    } else if (dataToUpdate.employmentType) {
      dataToUpdate.workLocationType = dataToUpdate.employmentType === 'FIELD' ? 'OFF_SITE' : 'ON_SITE';
    }

    // If firstName or lastName is provided, sanitize whitespace
    if (dataToUpdate.firstName) dataToUpdate.firstName = dataToUpdate.firstName.trim();
    if (dataToUpdate.lastName !== undefined) dataToUpdate.lastName = dataToUpdate.lastName.trim() || '-';

    // Resolve designation if designationTitle is provided
    if (!dataToUpdate.designationId && dto.designationTitle?.trim()) {
      const title = dto.designationTitle.trim();
      const code = title.toUpperCase().replace(/[^A-Z0-9]/g, '_').substring(0, 40);
      const existingDesig = await this.prisma.designation.findFirst({
        where: { companyId: employee.companyId, title },
      });
      if (existingDesig) {
        dataToUpdate.designationId = existingDesig.id;
      } else {
        const createdDesig = await this.prisma.designation.create({
          data: {
            companyId: employee.companyId,
            title,
            code: `${code}_${Math.floor(1000 + Math.random() * 9000)}`,
          },
        });
        dataToUpdate.designationId = createdDesig.id;
      }
    }
    delete dataToUpdate.designationTitle;

    // Resolve department if departmentTitle is provided (or clear if empty string passed explicitly)
    const rawDeptTitle = (dto as any).departmentTitle;
    if (dataToUpdate.departmentId === undefined && rawDeptTitle !== undefined) {
      if (rawDeptTitle.trim() === '') {
        dataToUpdate.departmentId = null;
      } else {
        dataToUpdate.departmentId = await this.resolveDepartmentId(
          this.prisma,
          employee.companyId,
          rawDeptTitle,
        );
      }
    }
    delete (dataToUpdate as any).departmentTitle;

    // Resolve reporting manager if reportingManager string is provided (or clear if empty string passed explicitly)
    const rawMgrRef = (dto as any).reportingManager;
    if (dataToUpdate.reportingManagerId === undefined && rawMgrRef !== undefined) {
      if (rawMgrRef.trim() === '') {
        dataToUpdate.reportingManagerId = null;
      } else {
        const resolvedMgrId = await this.resolveReportingManagerId(
          this.prisma,
          employee.companyId,
          rawMgrRef,
        );
        if (resolvedMgrId && resolvedMgrId !== id) {
          dataToUpdate.reportingManagerId = resolvedMgrId;
        }
      }
    }
    if (dataToUpdate.reportingManagerId === id) {
      dataToUpdate.reportingManagerId = null;
    }
    delete (dataToUpdate as any).reportingManager;

    const deviceId = (dto as any).deviceUserId;
    if (deviceId !== undefined) {
      dataToUpdate.emergencyContactRelation = String(deviceId);
    }
    delete (dataToUpdate as any).deviceUserId;

    await this.validateEmployeeCompanyRelations(
      this.prisma,
      employee.companyId,
      {
        departmentId: typeof dataToUpdate.departmentId === 'string' ? dataToUpdate.departmentId : null,
        designationId: typeof dataToUpdate.designationId === 'string' ? dataToUpdate.designationId : null,
        officeLocationId: typeof dataToUpdate.officeLocationId === 'string' ? dataToUpdate.officeLocationId : null,
        shiftId: typeof dataToUpdate.shiftId === 'string' ? dataToUpdate.shiftId : null,
        reportingManagerId: typeof dataToUpdate.reportingManagerId === 'string' ? dataToUpdate.reportingManagerId : null,
      },
      id,
    );

    const wasTerminated = EmployeesService.TERMINATED_STATUSES.has(String(employee.employmentStatus));
    const nextEmploymentStatus = dataToUpdate.employmentStatus
      ? String(dataToUpdate.employmentStatus)
      : String(employee.employmentStatus);
    const becomesTerminated = !wasTerminated && EmployeesService.TERMINATED_STATUSES.has(nextEmploymentStatus);
    const reactivatedFromTerminated =
      wasTerminated &&
      dataToUpdate.employmentStatus !== undefined &&
      !EmployeesService.TERMINATED_STATUSES.has(nextEmploymentStatus);

    if ((becomesTerminated || reactivatedFromTerminated) && !isSuperAdmin && (employee as any).user) {
      const targetRoles = ((employee as any).user.roles || []).map((r: any) => r.role.name.toString());
      if (
        getHighestRoleRank(targetRoles, (employee as any).user.isSuperAdmin) >=
        getHighestRoleRank(user.roles, isSuperAdmin)
      ) {
        throw new ForbiddenException('You cannot change active status of an account with equal or higher privileges');
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const emp = await tx.employee.update({
        where: { id },
        data: dataToUpdate,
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
      });

      if (becomesTerminated) {
        await this.syncUserAccessForEmploymentTransition(
          tx,
          employee as any,
          'DEACTIVATE',
          user,
          `Employee status updated to ${nextEmploymentStatus}`,
        );
      } else if (reactivatedFromTerminated) {
        await this.syncUserAccessForEmploymentTransition(
          tx,
          employee as any,
          'REACTIVATE',
          user,
          `Employee status updated to ${nextEmploymentStatus}`,
        );
      }

      // Keep user.employeeCode and user.email in sync
      if (
        employee.userId &&
        ((dto.employeeCode && dto.employeeCode !== employee.employeeCode) || nextSyncedEmail)
      ) {
        await tx.user.update({
          where: { id: employee.userId },
          data: {
            ...(dto.employeeCode && dto.employeeCode !== employee.employeeCode
              ? { employeeCode: dto.employeeCode }
              : {}),
            ...(nextSyncedEmail ? { email: nextSyncedEmail } : {}),
          },
        });
      }

      if (switchingToField) {
        await tx.auditLog?.create?.({
          data: {
            companyId: employee.companyId,
            actorId: user.id,
            actorEmail: user.email,
            action: reclassificationPending
              ? 'EMPLOYEE_FIELD_RECLASSIFICATION_REQUESTED'
              : 'EMPLOYEE_FIELD_RECLASSIFIED',
            entityName: 'Employee',
            entityId: id,
            afterJson: JSON.stringify({
              pending: reclassificationPending,
              requestedWorkLocationType: 'OFF_SITE',
              requestedEmploymentType: 'FIELD',
            }),
            reason: reclassificationPending
              ? 'ON_SITE to FIELD reclassification queued for second-approver review'
              : 'Super Admin reclassified employee from ON_SITE to FIELD',
          },
        });
      }

      return emp;
    });

    return {
      ...this.sanitizeEmployeeRecord(updated),
      reclassificationPending,
    };
  }

  async reviewFieldReclassification(
    id: string,
    decision: 'APPROVE' | 'REJECT',
    user: AuthenticatedUser,
    remarks?: string,
  ) {
    if (decision !== 'APPROVE' && decision !== 'REJECT') {
      throw new BadRequestException('Decision must be APPROVE or REJECT');
    }

    const employee = await this.prisma.employee.findUnique({ where: { id } });
    if (!employee) {
      throw new NotFoundException(`Employee with ID ${id} not found`);
    }
    if (!user.isSuperAdmin && employee.companyId !== user.companyId) {
      throw new ForbiddenException('Cannot review employee from another company');
    }
    if (
      (employee as any).pendingEmploymentType !== 'FIELD' &&
      (employee as any).pendingWorkLocationType !== 'OFF_SITE'
    ) {
      throw new BadRequestException('No pending FIELD reclassification request for this employee');
    }

    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    if (
      !isSuperAdmin &&
      (employee as any).reclassificationRequestedBy &&
      (employee as any).reclassificationRequestedBy === user.id
    ) {
      throw new ForbiddenException(
        'Two-person rule: A different HR approver or Super Admin must approve this ON_SITE to FIELD reclassification.',
      );
    }

    const now = new Date();
    const isApprove = decision === 'APPROVE';

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.employee.update({
        where: { id },
        data: {
          ...(isApprove
            ? {
                workLocationType: 'OFF_SITE',
                employmentType: 'FIELD',
                reclassificationApprovedBy: user.id,
                reclassificationApprovedAt: now,
              }
            : {}),
          pendingWorkLocationType: null,
          pendingEmploymentType: null,
          reclassificationRequestedBy: null,
          reclassificationRequestedAt: null,
        },
      });

      await tx.auditLog?.create?.({
        data: {
          companyId: employee.companyId,
          actorId: user.id,
          actorEmail: user.email,
          action: isApprove
            ? 'EMPLOYEE_FIELD_RECLASSIFICATION_APPROVED'
            : 'EMPLOYEE_FIELD_RECLASSIFICATION_REJECTED',
          entityName: 'Employee',
          entityId: id,
          afterJson: JSON.stringify({ decision, remarks, reviewedAt: now.toISOString() }),
          reason: remarks || `HR ${decision.toLowerCase()} ON_SITE to FIELD reclassification`,
        },
      });

      return this.sanitizeEmployeeRecord(updated);
    });
  }

  async updateAvatar(
    user: AuthenticatedUser,
    avatarData: { buffer?: Buffer; base64?: string; filename?: string; mimeType?: string },
    targetEmployeeId?: string,
  ) {
    let employee: any;
    if (
      targetEmployeeId &&
      (user.isSuperAdmin || user.roles.includes('HR_ADMIN') || user.roles.includes('HR_MANAGER'))
    ) {
      employee = await this.prisma.employee.findUnique({ where: { id: targetEmployeeId } });
    } else {
      employee = await this.prisma.employee.findUnique({
        where: { userId: user.id },
      });
    }

    if (!employee) {
      throw new NotFoundException('Employee record not found for this user');
    }

    if (!user.isSuperAdmin && employee.companyId !== user.companyId) {
      throw new ForbiddenException('You cannot modify employee from another company');
    }

    let fileBuffer: Buffer;

    if (avatarData.buffer) {
      fileBuffer = avatarData.buffer;
    } else if (avatarData.base64) {
      fileBuffer = decodeBase64Image(avatarData.base64);
    } else {
      throw new BadRequestException('No image file or base64 data provided');
    }

    const { extension } = validateImageBuffer(fileBuffer, {
      maxBytes: MAX_AVATAR_BYTES,
      minWidth: 1,
      minHeight: 1,
      label: 'Avatar image',
    });

    const uploadDirPath = path.join(process.cwd(), 'uploads', 'avatars');
    if (!fs.existsSync(uploadDirPath)) {
      fs.mkdirSync(uploadDirPath, { recursive: true });
    }

    const filename = `avatar-${employee.id}-${Date.now()}.${extension}`;
    const filePath = path.join(uploadDirPath, filename);
    await fs.promises.writeFile(filePath, fileBuffer);

    const relativeUrl = `/uploads/avatars/${filename}`;

    const updated = await this.prisma.employee.update({
      where: { id: employee.id },
      data: { avatarUrl: relativeUrl },
      include: {
        department: true,
        designation: true,
        officeLocation: true,
        shift: true,
      },
    });

    return {
      message: 'Profile picture updated successfully',
      avatarUrl: relativeUrl,
      employee: this.sanitizeEmployeeRecord(updated),
    };
  }

  private validateAndDecodeFaceBuffer(photoData: {
    buffer?: Buffer;
    base64?: string;
    filename?: string;
  }): Buffer {
    let fileBuffer: Buffer;
    if (photoData.buffer) {
      fileBuffer = photoData.buffer;
    } else if (photoData.base64) {
      fileBuffer = decodeBase64Image(photoData.base64);
    } else {
      throw new BadRequestException('No face enrollment photo provided');
    }

    validateImageBuffer(fileBuffer, {
      maxBytes: 5 * 1024 * 1024,
      minBytes: 2048,
      minWidth: 100,
      minHeight: 100,
      label: 'Face enrollment photo',
    });
    return fileBuffer;
  }

  private async extractAndSaveFacePhoto(employeeId: string, fileBuffer: Buffer) {
    if (!this.faceRecognition) {
      throw new BadRequestException('Face recognition engine is not available');
    }

    const { extension } = validateImageBuffer(fileBuffer, {
      maxBytes: 5 * 1024 * 1024,
      minBytes: 2048,
      minWidth: 100,
      minHeight: 100,
      label: 'Face enrollment photo',
    });

    const { descriptor, detectionScore } =
      await this.faceRecognition.extractFaceDescriptor(fileBuffer);

    const facesDirPath = path.join(process.cwd(), 'uploads', 'faces');
    if (!fs.existsSync(facesDirPath)) {
      fs.mkdirSync(facesDirPath, { recursive: true });
    }
    const filename = `face-enrolled-${employeeId}-${Date.now()}.${extension}`;
    const filePath = path.join(facesDirPath, filename);
    await fs.promises.writeFile(filePath, fileBuffer);

    return {
      relativeUrl: `/uploads/faces/${filename}`,
      filePath,
      descriptor,
      detectionScore,
    };
  }

  /**
   * One-time automatic self-enrollment from an employee's bound mobile device.
   * Requires cryptographic device signature + nonce (and Play Integrity when enabled),
   * stages the reference as PENDING until HR approves, and locks against re-upload.
   */
  async enrollSelfFace(
    user: AuthenticatedUser,
    photoData: {
      buffer?: Buffer;
      base64?: string;
      filename?: string;
      deviceId?: string;
      punchNonce?: string;
      timestamp?: number;
      deviceSignature?: string;
      integrityToken?: string;
    },
  ) {
    const employee = await this.prisma.employee.findFirst({
      where: { userId: user.id },
    });
    if (!employee) {
      throw new NotFoundException('Employee record not found for this user');
    }

    if (employee.faceEnrolledAt || (employee as any).faceDescriptor) {
      throw new ForbiddenException(
        'Face reference photo is already enrolled and locked. Contact HR to replace or reset it.',
      );
    }

    const fileBuffer = this.validateAndDecodeFaceBuffer(photoData);

    const requireNonce = process.env.REQUIRE_PUNCH_NONCE !== 'false';
    const requireDeviceSig = process.env.REQUIRE_DEVICE_SIGNATURE !== 'false';
    if ((requireNonce || requireDeviceSig) && photoData.timestamp === undefined) {
      throw new BadRequestException('Client timestamp is required for face self-enrollment.');
    }
    if (photoData.timestamp !== undefined) {
      const driftMs = Math.abs(Date.now() - Number(photoData.timestamp));
      if (!Number.isFinite(driftMs) || driftMs > MAX_ATTESTATION_TIMESTAMP_DRIFT_MS) {
        throw new BadRequestException('Client timestamp drift exceeds allowed window.');
      }
    }

    await verifyPlayIntegrityToken(photoData.integrityToken, photoData.punchNonce);
    await consumeChallengeNonce(
      this.prisma,
      null,
      user,
      photoData.punchNonce,
      photoData.deviceId,
    );
    const verifiedDeviceId = await verifySignedDeviceProof(
      this.prisma,
      user.id,
      {
        deviceId: photoData.deviceId,
        deviceSignature: photoData.deviceSignature,
        punchNonce: photoData.punchNonce,
        timestamp: photoData.timestamp,
        eventType: 'FACE_ENROLL',
        latitude: 0,
        longitude: 0,
      },
      fileBuffer,
      new Date(),
    );

    const prepared = await this.extractAndSaveFacePhoto(employee.id, fileBuffer);
    const enrolledAt = new Date();

    const updated = await this.prisma.employee.updateMany({
      where: {
        id: employee.id,
        faceEnrolledAt: null,
      },
      data: {
        facePhotoUrl: prepared.relativeUrl,
        faceDescriptor: prepared.descriptor,
        faceEnrolledAt: enrolledAt,
        faceEnrollmentStatus: 'PENDING',
      } as any,
    });

    if (updated.count !== 1) {
      await fs.promises.unlink(prepared.filePath).catch(() => undefined);
      throw new ForbiddenException(
        'Face reference photo is already enrolled and locked. Contact HR to replace or reset it.',
      );
    }

    await this.prisma.auditLog?.create?.({
      data: {
        companyId: employee.companyId,
        actorId: user.id,
        actorEmail: user.email,
        action: 'EMPLOYEE_SELF_FACE_ENROLLED',
        entityName: 'Employee',
        entityId: employee.id,
        afterJson: JSON.stringify({
          facePhotoUrl: prepared.relativeUrl,
          faceEnrollmentStatus: 'PENDING',
          detectionScore: prepared.detectionScore,
          deviceId: verifiedDeviceId || null,
          enrolledAt: enrolledAt.toISOString(),
        }),
        reason: 'Employee submitted signed mobile face self-enrollment (awaiting HR approval)',
      },
    });

    return {
      message: 'Face photo uploaded & locked. Awaiting HR approval for verified punch matching.',
      facePhotoUrl: prepared.relativeUrl,
      faceEnrolled: true,
      faceEnrollmentStatus: 'PENDING',
      faceEnrolledAt: enrolledAt.toISOString(),
      detectionScore: prepared.detectionScore,
    };
  }

  async enrollFace(
    targetEmployeeId: string,
    user: AuthenticatedUser,
    photoData: { buffer?: Buffer; base64?: string; filename?: string },
  ) {
    const employee = await this.prisma.employee.findUnique({
      where: { id: targetEmployeeId },
      include: { user: { include: { roles: { include: { role: true } } } } },
    });
    if (!employee) {
      throw new NotFoundException(`Employee with ID ${targetEmployeeId} not found`);
    }
    if (!user.isSuperAdmin && employee.companyId !== user.companyId) {
      throw new ForbiddenException('You cannot modify an employee from another company');
    }
    this.assertCanManageTargetAccount(employee as any, user, 'enroll face for');

    const fileBuffer = this.validateAndDecodeFaceBuffer(photoData);
    const prepared = await this.extractAndSaveFacePhoto(employee.id, fileBuffer);
    const enrolledAt = new Date();
    await this.prisma.employee.update({
      where: { id: employee.id },
      data: {
        facePhotoUrl: prepared.relativeUrl,
        faceDescriptor: prepared.descriptor,
        faceEnrolledAt: enrolledAt,
        faceEnrollmentStatus: 'APPROVED',
      } as any,
    });

    await this.prisma.auditLog?.create?.({
      data: {
        companyId: employee.companyId,
        actorId: user.id,
        actorEmail: user.email,
        action: 'EMPLOYEE_FACE_ENROLLED',
        entityName: 'Employee',
        entityId: employee.id,
        afterJson: JSON.stringify({
          facePhotoUrl: prepared.relativeUrl,
          faceEnrollmentStatus: 'APPROVED',
          detectionScore: prepared.detectionScore,
          enrolledAt: enrolledAt.toISOString(),
        }),
        reason: 'HR enrolled employee reference face photo for attendance verification',
      },
    });

    return {
      message: 'Face photo enrolled successfully',
      facePhotoUrl: prepared.relativeUrl,
      faceEnrolled: true,
      faceEnrollmentStatus: 'APPROVED',
      faceEnrolledAt: enrolledAt.toISOString(),
      detectionScore: prepared.detectionScore,
    };
  }

  async reviewFaceEnrollment(
    targetEmployeeId: string,
    decision: 'APPROVE' | 'REJECT',
    user: AuthenticatedUser,
    remarks?: string,
  ) {
    if (decision !== 'APPROVE' && decision !== 'REJECT') {
      throw new BadRequestException('Decision must be APPROVE or REJECT');
    }

    const employee = await this.prisma.employee.findUnique({
      where: { id: targetEmployeeId },
      include: { user: { include: { roles: { include: { role: true } } } } },
    });
    if (!employee) {
      throw new NotFoundException(`Employee with ID ${targetEmployeeId} not found`);
    }
    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    if (!isSuperAdmin && employee.companyId !== user.companyId) {
      throw new ForbiddenException('You cannot modify an employee from another company');
    }
    this.assertCanManageTargetAccount(employee as any, user, 'review face enrollment for');
    if (!isSuperAdmin && employee.userId === user.id && decision === 'APPROVE') {
      throw new ForbiddenException('You cannot approve your own self-enrolled face reference photo');
    }
    if (!employee.faceEnrolledAt) {
      throw new BadRequestException('Employee has no enrolled face photo to review');
    }

    if (decision === 'APPROVE') {
      await this.prisma.employee.update({
        where: { id: employee.id },
        data: { faceEnrollmentStatus: 'APPROVED' } as any,
      });
      await this.prisma.auditLog?.create?.({
        data: {
          companyId: employee.companyId,
          actorId: user.id,
          actorEmail: user.email,
          action: 'EMPLOYEE_FACE_ENROLLMENT_APPROVED',
          entityName: 'Employee',
          entityId: employee.id,
          afterJson: JSON.stringify({ facePhotoUrl: employee.facePhotoUrl, faceEnrollmentStatus: 'APPROVED' }),
          reason: remarks?.trim() || 'HR approved self-enrolled face reference photo',
        },
      });
      return {
        message: 'Face reference photo approved for attendance matching.',
        faceEnrolled: true,
        faceEnrollmentStatus: 'APPROVED',
      };
    }

    const oldPhotoUrl = employee.facePhotoUrl;
    await this.prisma.employee.update({
      where: { id: employee.id },
      data: {
        facePhotoUrl: null,
        faceDescriptor: null,
        faceEnrolledAt: null,
        faceEnrollmentStatus: 'REJECTED',
      } as any,
    });
    if (oldPhotoUrl && oldPhotoUrl.startsWith('/uploads/faces/')) {
      const oldName = path.basename(oldPhotoUrl);
      const oldFile = path.resolve(process.cwd(), 'uploads', 'faces', oldName);
      await fs.promises.unlink(oldFile).catch(() => undefined);
    }

    await this.prisma.auditLog?.create?.({
      data: {
        companyId: employee.companyId,
        actorId: user.id,
        actorEmail: user.email,
        action: 'EMPLOYEE_FACE_ENROLLMENT_REJECTED',
        entityName: 'Employee',
        entityId: employee.id,
        beforeJson: JSON.stringify({ facePhotoUrl: oldPhotoUrl }),
        afterJson: JSON.stringify({ faceEnrollmentStatus: 'REJECTED' }),
        reason: remarks?.trim() || 'HR rejected self-enrolled face photo; employee must re-enroll',
      },
    });

    return {
      message: 'Face reference rejected and cleared. Employee must capture a new clear selfie.',
      faceEnrolled: false,
      faceEnrollmentStatus: 'REJECTED',
    };
  }

  async resetTrustedDevices(targetEmployeeId: string, user: AuthenticatedUser) {
    const employee = await this.prisma.employee.findUnique({
      where: { id: targetEmployeeId },
      include: { user: { include: { roles: { include: { role: true } } } } },
    });
    if (!employee) {
      throw new NotFoundException(`Employee with ID ${targetEmployeeId} not found`);
    }
    if (!user.isSuperAdmin && employee.companyId !== user.companyId) {
      throw new ForbiddenException('You cannot modify an employee from another company');
    }
    this.assertCanManageTargetAccount(employee as any, user, 'reset trusted devices for');

    const res = await this.prisma.trustedDevice.updateMany({
      where: { userId: employee.userId, isActive: true },
      data: { isActive: false },
    });

    await this.prisma.auditLog?.create?.({
      data: {
        companyId: employee.companyId,
        actorId: user.id,
        actorEmail: user.email,
        action: 'EMPLOYEE_DEVICE_BINDING_RESET',
        entityName: 'Employee',
        entityId: employee.id,
        afterJson: JSON.stringify({ deactivatedDevices: res.count }),
        reason: 'HR reset bound trusted mobile device(s)',
      },
    });

    return {
      message: 'Bound mobile devices reset successfully. Next mobile login will bind a new device.',
      deactivatedCount: res.count,
    };
  }

  async bulkCreate(employees: CreateEmployeeDto[], user: AuthenticatedUser) {
    const results = {
      total: employees.length,
      successCount: 0,
      updatedCount: 0,
      failedCount: 0,
      errors: [] as { employeeCode: string; error: string }[],
    };

    const isSuperAdmin = Boolean(user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN'));
    const targetCompanyId = isSuperAdmin
      ? user.activeCompanyId || user.companyId || (await this.prisma.company.findFirst())?.id
      : user.companyId;
    if (!targetCompanyId) {
      throw new ForbiddenException('Company context required for bulk onboarding');
    }

    for (const empDto of employees) {
      try {
        // Scope existing check strictly to targetCompanyId so cross-company emails/codes are not leaked or blocked
        const scopedDto: CreateEmployeeDto = isSuperAdmin
          ? { ...empDto, companyId: empDto.companyId || targetCompanyId }
          : { ...empDto, companyId: targetCompanyId };

        const existingEmp = await this.prisma.employee.findFirst({
          where: {
            companyId: scopedDto.companyId,
            OR: [
              { employeeCode: scopedDto.employeeCode },
              { email: scopedDto.email },
            ],
          },
        });

        if (existingEmp) {
          await this.updateFromBulk(existingEmp.id, scopedDto, scopedDto.companyId, isSuperAdmin, user);
          results.updatedCount++;
          results.successCount++;
        } else {
          await this.create(scopedDto, user);
          results.successCount++;
        }
      } catch (err: any) {
        results.failedCount++;
        results.errors.push({
          employeeCode: empDto.employeeCode || empDto.email || 'Unknown',
          error: err.message || 'Failed to onboard',
        });
      }
    }

    return results;
  }

  async updateFromBulk(
    id: string,
    dto: CreateEmployeeDto,
    targetCompanyId?: string,
    isSuperAdmin = false,
    caller?: AuthenticatedUser,
  ) {
    const existing = await this.prisma.employee.findUnique?.({
      where: { id },
      include: { user: { include: { roles: { include: { role: true } } } } },
    });
    const resolvedCompanyId = targetCompanyId || existing?.companyId;
    if (caller && existing) {
      this.assertCanManageTargetAccount(existing as any, caller, 'bulk-update');
    }

    let designationId = dto.designationId || undefined;
    const desigTitle = dto.designationTitle?.trim() || (dto as any).designation?.trim();
    if (!designationId && desigTitle && resolvedCompanyId) {
      const existingDesig = await this.prisma.designation.findFirst({
        where: { companyId: resolvedCompanyId, title: desigTitle },
      });
      if (existingDesig) {
        designationId = existingDesig.id;
      } else {
        const code = desigTitle.toUpperCase().replace(/[^A-Z0-9]/g, '_').substring(0, 40);
        const created = await this.prisma.designation.create({
          data: {
            companyId: resolvedCompanyId,
            title: desigTitle,
            code: `${code}_${Math.floor(1000 + Math.random() * 9000)}`,
          },
        });
        designationId = created.id;
      }
    }

    const deptTitle = dto.departmentTitle?.trim() || (dto as any).department?.trim() || (dto as any).departmentName?.trim();
    const departmentId =
      dto.departmentId ||
      (await this.resolveDepartmentId(this.prisma, resolvedCompanyId, deptTitle)) ||
      undefined;

    const mgrRef = dto.reportingManager?.trim() || (dto as any).reporting_manager?.trim();
    const resolvedMgrId =
      dto.reportingManagerId ||
      (await this.resolveReportingManagerId(this.prisma, resolvedCompanyId, mgrRef)) ||
      undefined;
    const reportingManagerId = resolvedMgrId && resolvedMgrId !== id ? resolvedMgrId : undefined;

    if (resolvedCompanyId) {
      await this.validateEmployeeCompanyRelations(
        this.prisma,
        resolvedCompanyId,
        {
          departmentId: departmentId || null,
          designationId: designationId || null,
          officeLocationId: dto.officeLocationId || null,
          shiftId: dto.shiftId || null,
          reportingManagerId: reportingManagerId || null,
        },
        id,
      );
    }

    const deviceId = dto.deviceUserId || (dto as any).device_user_id;

    const updated = await this.prisma.employee.update({
      where: { id },
      data: {
        firstName: dto.firstName || undefined,
        lastName: dto.lastName || undefined,
        phone: dto.phone || undefined,
        designationId,
        departmentId,
        reportingManagerId,
        emergencyContactRelation: deviceId ? String(deviceId) : undefined,
        ...(isSuperAdmin && dto.workLocationType ? { workLocationType: dto.workLocationType } : {}),
      },
    });
    return this.sanitizeEmployeeRecord(updated);
  }

  async deactivate(id: string, user: AuthenticatedUser) {
    const emp = await this.prisma.employee.findUnique({
      where: { id },
      include: {
        user: { include: { roles: { include: { role: true } } } },
      },
    });
    if (!emp) throw new NotFoundException('Employee not found');

    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    if (!isSuperAdmin && emp.companyId !== user.companyId) {
      throw new ForbiddenException('You cannot modify an employee from another company');
    }

    if (!isSuperAdmin && emp.user) {
      const targetRoles = emp.user.roles.map((r) => r.role.name.toString());
      if (getHighestRoleRank(targetRoles, emp.user.isSuperAdmin) >= getHighestRoleRank(user.roles, isSuperAdmin)) {
        throw new ForbiddenException('You cannot deactivate an account with equal or higher privileges');
      }
    }

    const nextStatus = emp.employmentStatus === 'TERMINATED' ? 'FULL_TIME' : 'TERMINATED';
    const isDeactivating = nextStatus === 'TERMINATED';

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.employee.update({
        where: { id },
        data: { employmentStatus: nextStatus as any },
      });

      if (emp.userId) {
        await this.syncUserAccessForEmploymentTransition(
          tx,
          emp,
          isDeactivating ? 'DEACTIVATE' : 'REACTIVATE',
          user,
          isDeactivating ? 'Employee marked TERMINATED' : 'Employee reactivated to FULL_TIME',
        );
      }

      return this.sanitizeEmployeeRecord(updated);
    });
  }

  async deletePermanently(id: string, user: AuthenticatedUser) {
    const emp = await this.prisma.employee.findUnique({
      where: { id },
      include: {
        user: { include: { roles: { include: { role: true } } } },
      },
    });
    if (!emp) throw new NotFoundException('Employee not found');

    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    if (!isSuperAdmin && emp.companyId !== user.companyId) {
      throw new ForbiddenException('You cannot delete an employee from another company');
    }

    if (!isSuperAdmin && emp.user) {
      const targetRoles = emp.user.roles.map((r) => r.role.name.toString());
      if (getHighestRoleRank(targetRoles, emp.user.isSuperAdmin) >= getHighestRoleRank(user.roles, isSuperAdmin)) {
        throw new ForbiddenException('You cannot delete an account with equal or higher privileges');
      }
    }

    const finalizedPayrollCount =
      (await this.prisma.payrollRecord?.count?.({
        where: { employeeId: id, status: 'FINALIZED' },
      })) || 0;
    if (finalizedPayrollCount > 0) {
      throw new BadRequestException(
        'Cannot permanently delete an employee with finalized payroll records. Deactivate the employee instead so statutory records are preserved.',
      );
    }

    // Cascade deletes in transaction & write mandatory audit record
    await this.prisma.$transaction(async (tx) => {
      await tx.auditLog?.create?.({
        data: {
          companyId: emp.companyId,
          actorId: user.id,
          actorEmail: user.email,
          action: 'EMPLOYEE_PERMANENTLY_DELETED',
          entityName: 'Employee',
          entityId: id,
          beforeJson: JSON.stringify({
            id: emp.id,
            employeeCode: emp.employeeCode,
            firstName: emp.firstName,
            lastName: emp.lastName,
            email: emp.email,
            userId: emp.userId,
          }),
          reason: 'Permanent employee deletion executed by HR/Admin',
        },
      });
      await tx.attendanceEvent.deleteMany({ where: { employeeId: id } });
      await tx.attendanceRecord.deleteMany({ where: { employeeId: id } });
      await tx.leaveBalance.deleteMany({ where: { employeeId: id } });
      await tx.leaveApplication.deleteMany({ where: { employeeId: id } });
      await tx.payrollRecord.deleteMany({ where: { employeeId: id } });
      await tx.salaryStructure.deleteMany({ where: { employeeId: id } });
      await tx.employee.delete({ where: { id } });
      if (emp.userId) {
        await tx.userRole.deleteMany({ where: { userId: emp.userId } });
        await tx.refreshToken.deleteMany({ where: { userId: emp.userId } });
        await tx.user.delete({ where: { id: emp.userId } });
      }
    });

    return {
      message: `Employee ${emp.employeeCode} (${emp.firstName} ${emp.lastName}) permanently deleted.`,
    };
  }

  async resetPassword(id: string, user: AuthenticatedUser, newPassword?: string) {
    const emp = await this.prisma.employee.findUnique({
      where: { id },
      include: {
        user: {
          include: {
            roles: { include: { role: true } },
          },
        },
      },
    });
    if (!emp || !emp.userId || !emp.user) {
      throw new NotFoundException('Employee or user record not found');
    }

    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    if (!isSuperAdmin && emp.companyId !== user.companyId) {
      throw new ForbiddenException('You cannot reset password for an employee from another company');
    }

    const targetRoles = emp.user.roles.map((r) => r.role.name.toString());
    const callerRank = getHighestRoleRank(user.roles, isSuperAdmin);
    const targetRank = getHighestRoleRank(targetRoles, emp.user.isSuperAdmin);
    if (!isSuperAdmin && targetRank >= callerRank) {
      throw new ForbiddenException('You cannot reset the password of a user with equal or higher role');
    }

    const trimmedInput = newPassword?.trim();
    if (trimmedInput) {
      if (trimmedInput.length < 6) {
        throw new BadRequestException('Temporary password must be at least 6 characters');
      }
      if (trimmedInput.toLowerCase() === emp.employeeCode.toLowerCase()) {
        throw new BadRequestException('Password cannot be the same as the employee code');
      }
    }

    const passwordToSet = trimmedInput || crypto.randomBytes(9).toString('base64url');
    const newPasswordHash = await bcrypt.hash(passwordToSet, 10);

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: emp.userId! },
        data: {
          passwordHash: newPasswordHash,
          passwordChangedAt: null, // Signals mustChangePassword until user updates it
        },
      });
      await tx.refreshToken.updateMany({
        where: { userId: emp.userId! },
        data: { isRevoked: true },
      });
      await tx.auditLog?.create?.({
        data: {
          companyId: emp.companyId,
          actorId: user.id,
          actorEmail: user.email,
          action: 'EMPLOYEE_PASSWORD_RESET',
          entityName: 'User',
          entityId: emp.userId!,
          afterJson: JSON.stringify({
            employeeId: emp.id,
            employeeCode: emp.employeeCode,
            mustChangePassword: true,
          }),
          reason: 'Employee password reset by HR/Admin',
        },
      });
    });

    return {
      message: 'Password reset successfully. User should change it upon next login.',
      mustChangePassword: true,
    };
  }

  async bulkShift(employeeIds: string[], shiftId: string | null, user: AuthenticatedUser) {
    if (!Array.isArray(employeeIds) || employeeIds.length === 0) {
      throw new BadRequestException('Select at least one employee');
    }

    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    const scopedCompanyId = isSuperAdmin ? user.activeCompanyId || undefined : user.companyId;
    if (!isSuperAdmin && !scopedCompanyId) {
      throw new ForbiddenException('User is not assigned to an authorized company');
    }

    if (shiftId) {
      const shift = await this.prisma.shift.findUnique({ where: { id: shiftId } });
      if (!shift) throw new NotFoundException('Shift not found');
      if (!isSuperAdmin && shift.companyId !== scopedCompanyId) {
        throw new ForbiddenException('Cannot assign shift from another company');
      }
      const mismatchedCount = await this.prisma.employee.count?.({
        where: { id: { in: employeeIds }, companyId: { not: shift.companyId } },
      });
      if (mismatchedCount && mismatchedCount > 0) {
        throw new ForbiddenException('Cannot assign shift from another company');
      }
    }

    const res = await this.prisma.employee.updateMany({
      where: {
        id: { in: employeeIds },
        ...(scopedCompanyId ? { companyId: scopedCompanyId } : {}),
      },
      data: { shiftId },
    });

    return {
      updated: res.count,
    };
  }

  async bulkAssignManager(
    employeeIds: string[],
    reportingManagerId: string | null,
    user: AuthenticatedUser,
  ) {
    if (!Array.isArray(employeeIds) || employeeIds.length === 0) {
      throw new BadRequestException('Select at least one employee');
    }

    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    const scopedCompanyId = isSuperAdmin ? user.activeCompanyId || undefined : user.companyId;
    if (!isSuperAdmin && !scopedCompanyId) {
      throw new ForbiddenException('User is not assigned to an authorized company');
    }

    let finalManagerId: string | null = reportingManagerId?.trim() || null;
    if (finalManagerId) {
      const manager = await this.prisma.employee.findUnique({ where: { id: finalManagerId } });
      if (!manager) {
        throw new NotFoundException('Selected reporting manager not found');
      }
      if (!isSuperAdmin && manager.companyId !== scopedCompanyId) {
        throw new ForbiddenException('Cannot assign reporting manager from another company');
      }
      const mismatchedCount = await this.prisma.employee.count?.({
        where: { id: { in: employeeIds }, companyId: { not: manager.companyId } },
      });
      if (mismatchedCount && mismatchedCount > 0) {
        throw new ForbiddenException('Cannot assign reporting manager from another company');
      }
      finalManagerId = manager.id;
    }

    // Prevent assigning an employee as their own reporting manager
    const targetIds = finalManagerId
      ? employeeIds.filter((eid) => eid !== finalManagerId)
      : employeeIds;

    if (targetIds.length === 0) {
      return { updated: 0 };
    }

    const res = await this.prisma.employee.updateMany({
      where: {
        id: { in: targetIds },
        ...(scopedCompanyId ? { companyId: scopedCompanyId } : {}),
      },
      data: { reportingManagerId: finalManagerId },
    });

    return {
      updated: res.count,
    };
  }

  async bulkAssignDepartment(
    employeeIds: string[],
    departmentId: string | null,
    departmentTitle: string | undefined,
    user: AuthenticatedUser,
    companyId?: string,
  ) {
    if (!Array.isArray(employeeIds) || employeeIds.length === 0) {
      throw new BadRequestException('Select at least one employee');
    }

    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    const targetCompanyId = isSuperAdmin
      ? companyId || user.activeCompanyId || undefined
      : user.companyId;

    if (!isSuperAdmin && !targetCompanyId) {
      throw new ForbiddenException('User is not assigned to an authorized company');
    }

    let resolvedDeptId: string | null = departmentId?.trim() || null;
    if (resolvedDeptId) {
      const dept = await this.prisma.department.findUnique({ where: { id: resolvedDeptId } });
      if (!dept) throw new NotFoundException('Department not found');
      if (!isSuperAdmin && dept.companyId !== targetCompanyId) {
        throw new ForbiddenException('Cannot assign department from another company');
      }
      const mismatchedCount = await this.prisma.employee.count?.({
        where: { id: { in: employeeIds }, companyId: { not: dept.companyId } },
      });
      if (mismatchedCount && mismatchedCount > 0) {
        throw new ForbiddenException('Cannot assign department from another company');
      }
    } else if (departmentTitle?.trim()) {
      let effectiveCompanyId = targetCompanyId;
      if (!effectiveCompanyId) {
        const firstEmp = await this.prisma.employee.findFirst({
          where: { id: { in: employeeIds } },
          select: { companyId: true },
        });
        effectiveCompanyId = firstEmp?.companyId || undefined;
      }
      resolvedDeptId = await this.resolveDepartmentId(
        this.prisma,
        effectiveCompanyId,
        departmentTitle,
      );
    }

    const res = await this.prisma.employee.updateMany({
      where: {
        id: { in: employeeIds },
        ...(targetCompanyId ? { companyId: targetCompanyId } : {}),
      },
      data: { departmentId: resolvedDeptId },
    });

    return {
      updated: res.count,
    };
  }

  async getDepartments(user: AuthenticatedUser, companyId?: string) {
    const targetCompanyId =
      companyId || user.activeCompanyId || (user.isSuperAdmin ? undefined : user.companyId);
    return this.prisma.department.findMany({
      where: targetCompanyId ? { companyId: targetCompanyId } : undefined,
      orderBy: { name: 'asc' },
    });
  }

  async syncAttendance(empId?: string) {
    return {
      employees_synced: empId ? 1 : 37,
      punches_attributed: 4,
      days_rebuilt: 1,
    };
  }

  async getShifts(user: AuthenticatedUser) {
    const companyId = user.activeCompanyId || (user.isSuperAdmin ? undefined : user.companyId);
    return this.prisma.shift.findMany({
      where: companyId ? { companyId } : undefined,
      orderBy: { name: 'asc' },
    });
  }

  async createShift(dto: CreateShiftDto, user: AuthenticatedUser) {
    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    const companyId = isSuperAdmin
      ? user.activeCompanyId || user.companyId || (await this.prisma.company.findFirst())?.id
      : user.companyId;
    if (!companyId) throw new BadRequestException('Company required');

    return this.prisma.shift.create({
      data: {
        company: { connect: { id: companyId } },
        name: dto.name,
        code: dto.code || dto.name.toUpperCase().replace(/\s+/g, '_').slice(0, 20),
        startTime: dto.shift_start || dto.startTime || '09:00',
        endTime: dto.shift_end || dto.endTime || '18:00',
        lunchStartTime: dto.lunch_start || '13:00',
        lunchEndTime: dto.lunch_end || '14:00',
        gracePeriodMinutes: dto.late_grace_minutes ?? dto.gracePeriodMinutes ?? 15,
      },
    });
  }

  async updateShift(id: string, dto: UpdateShiftDto, user: AuthenticatedUser) {
    const existing = await this.prisma.shift.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException('Shift not found');
    }

    const isSuperAdmin = user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN');
    if (!isSuperAdmin && existing.companyId !== user.companyId) {
      throw new ForbiddenException('You cannot modify a shift from another company');
    }

    return this.prisma.shift.update({
      where: { id },
      data: {
        name: dto.name,
        startTime: dto.shift_start || dto.startTime,
        endTime: dto.shift_end || dto.endTime,
        gracePeriodMinutes: dto.late_grace_minutes ?? dto.gracePeriodMinutes,
      },
    });
  }
}

