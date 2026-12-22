import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { PrismaModule } from './prisma/prisma.module';
import { FaceRecognitionModule } from './common/services/face-recognition.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { CompanyIsolationGuard } from './common/guards/company-isolation.guard';
import { UploadsController } from './common/controllers/uploads.controller';
import { AuthModule } from './auth/auth.module';
import { CompaniesModule } from './companies/companies.module';
import { OfficesModule } from './offices/offices.module';
import { EmployeesModule } from './employees/employees.module';
import { AttendanceModule } from './attendance/attendance.module';
import { LeaveModule } from './leave/leave.module';
import { CalendarModule } from './calendar/calendar.module';
import { PayrollModule } from './payroll/payroll.module';
import { CircularsModule } from './circulars/circulars.module';
import { NotificationsModule } from './notifications/notifications.module';
import { HelpdeskModule } from './helpdesk/helpdesk.module';
import { ReportsModule } from './reports/reports.module';
import { AuditModule } from './audit/audit.module';
import { TrackingModule } from './tracking/tracking.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env', '../../.env'],
    }),
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 100,
      },
    ]),
    ScheduleModule.forRoot(),
    PrismaModule,
    FaceRecognitionModule,
    AuthModule,
    CompaniesModule,
    OfficesModule,
    EmployeesModule,
    AttendanceModule,
    LeaveModule,
    CalendarModule,
    PayrollModule,
    CircularsModule,
    NotificationsModule,
    HelpdeskModule,
    ReportsModule,
    AuditModule,
    TrackingModule,
  ],
  controllers: [UploadsController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: CompanyIsolationGuard,
    },
  ],
})
export class AppModule {}
