import { ApiProperty } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsString,
  IsDateString,
  IsOptional,
  IsBoolean,
  IsEnum,
  IsIn,
  IsNumber,
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  ValidationArguments,
} from 'class-validator';
import { HalfDayPeriod, LeaveStatus } from '@prisma/client';
import { MS_PER_DAY, tryParseDateOnlyUtc } from '../../common/utils/date.util';

export const MAX_LEAVE_RANGE_DAYS = 90;

@ValidatorConstraint({ name: 'MaxLeaveRange', async: false })
export class MaxLeaveRangeConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const obj = args.object as { startDate?: string; endDate?: string };
    if (!obj?.startDate || !obj?.endDate) return true;
    const start = tryParseDateOnlyUtc(obj.startDate);
    const end = tryParseDateOnlyUtc(obj.endDate);
    if (!start || !end || end < start) return true;
    const days = Math.round((end.getTime() - start.getTime()) / MS_PER_DAY) + 1;
    return days <= MAX_LEAVE_RANGE_DAYS;
  }

  defaultMessage(): string {
    return `Leave date range cannot exceed ${MAX_LEAVE_RANGE_DAYS} days per application`;
  }
}

@ValidatorConstraint({ name: 'SingleDayHalfDay', async: false })
export class SingleDayHalfDayConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const obj = args.object as { startDate?: string; endDate?: string; isHalfDay?: boolean };
    if (!obj?.isHalfDay || !obj?.startDate || !obj?.endDate) return true;
    const start = tryParseDateOnlyUtc(obj.startDate);
    const end = tryParseDateOnlyUtc(obj.endDate);
    if (!start || !end) return true;
    return start.getTime() === end.getTime();
  }

  defaultMessage(): string {
    return 'Half-day leave can only be applied for a single date';
  }
}

export class ApplyLeaveDto {
  @ApiProperty({ example: 'leave-type-uuid' })
  @IsNotEmpty()
  @IsString()
  leaveTypeId: string;

  @ApiProperty({ example: '2026-10-20' })
  @IsNotEmpty()
  @IsDateString()
  startDate: string;

  @ApiProperty({ example: '2026-10-21' })
  @IsNotEmpty()
  @IsDateString()
  @Validate(MaxLeaveRangeConstraint)
  endDate: string;

  @ApiProperty({ required: false, default: false })
  @IsOptional()
  @IsBoolean()
  @Validate(SingleDayHalfDayConstraint)
  isHalfDay?: boolean;

  @ApiProperty({ required: false, enum: HalfDayPeriod })
  @IsOptional()
  @IsEnum(HalfDayPeriod)
  halfDayPeriod?: HalfDayPeriod;

  @ApiProperty({ example: 'Personal emergency / family function' })
  @IsNotEmpty()
  @IsString()
  reason: string;

  @ApiProperty({ required: false, example: '/uploads/medical_cert.pdf' })
  @IsOptional()
  @IsString()
  attachmentPath?: string;
}

export class CalculateLeavePreviewDto {
  @ApiProperty({ example: 'leave-type-uuid' })
  @IsNotEmpty()
  @IsString()
  leaveTypeId: string;

  @ApiProperty({ example: '2026-10-20' })
  @IsNotEmpty()
  @IsDateString()
  startDate: string;

  @ApiProperty({ example: '2026-10-21' })
  @IsNotEmpty()
  @IsDateString()
  @Validate(MaxLeaveRangeConstraint)
  endDate: string;

  @ApiProperty({ required: false, default: false })
  @IsOptional()
  @IsBoolean()
  @Validate(SingleDayHalfDayConstraint)
  isHalfDay?: boolean;
}

export class ReviewLeaveDto {
  @ApiProperty({ enum: [LeaveStatus.APPROVED, LeaveStatus.REJECTED], example: LeaveStatus.APPROVED })
  @IsNotEmpty()
  @IsEnum(LeaveStatus)
  @IsIn([LeaveStatus.APPROVED, LeaveStatus.REJECTED])
  status: LeaveStatus;

  @ApiProperty({ required: false, example: 'Approved' })
  @IsOptional()
  @IsString()
  reviewRemarks?: string;
}

export class CreateLeaveTypeDto {
  @ApiProperty({ example: 'Paternity Leave' })
  @IsNotEmpty()
  @IsString()
  name: string;

  @ApiProperty({ example: 'PL' })
  @IsNotEmpty()
  @IsString()
  code: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiProperty({ default: true })
  @IsOptional()
  @IsBoolean()
  isPaid?: boolean;

  @ApiProperty({ example: 5 })
  @IsNotEmpty()
  @IsNumber()
  annualEntitlement: number;

  @ApiProperty({ required: false, default: 5 })
  @IsOptional()
  @IsNumber()
  maxConsecutiveDays?: number;

  @ApiProperty({ required: false, default: false })
  @IsOptional()
  @IsBoolean()
  requiresDocProof?: boolean;

  @ApiProperty({ required: false, description: 'Company ID (for Super Admin)' })
  @IsOptional()
  @IsString()
  companyId?: string;
}
