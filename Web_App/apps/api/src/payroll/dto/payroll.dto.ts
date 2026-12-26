import { ApiProperty } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsNumber,
  IsString,
  IsOptional,
  IsBoolean,
  IsArray,
  ValidateNested,
  ArrayMaxSize,
  MaxLength,
  IsInt,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';

const MAX_SALARY_AMOUNT = 100_000_000;

export class ProcessPayrollDto {
  @ApiProperty({ example: 2026 })
  @IsNotEmpty()
  @IsNumber()
  year: number;

  @ApiProperty({ example: 10, description: 'Month (1-12)' })
  @IsNotEmpty()
  @IsNumber()
  @Min(1)
  @Max(12)
  month: number;

  @ApiProperty({ required: false, description: 'Target Company ID (for Super Admin)' })
  @IsOptional()
  @IsString()
  companyId?: string;
}

export class OverridePayrollItemDto {
  @ApiProperty({ example: 'payroll-record-uuid' })
  @IsNotEmpty()
  @IsString()
  recordId: string;

  @ApiProperty({ example: 85000 })
  @IsNotEmpty()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  netSalary: number;

  @ApiProperty({ example: 'Approved special bonus adjustment by management' })
  @IsNotEmpty()
  @IsString()
  reason: string;
}

export class CreateSalaryStructureDto {
  @ApiProperty({ example: 'employee-uuid' })
  @IsNotEmpty()
  @IsString()
  employeeId: string;

  @ApiProperty({ example: 50000 })
  @IsNotEmpty()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  basicSalary: number;

  @ApiProperty({ example: 20000 })
  @IsNotEmpty()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  hra: number;

  @ApiProperty({ example: 1600 })
  @IsNotEmpty()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  conveyance: number;

  @ApiProperty({ example: 13400 })
  @IsNotEmpty()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  specialAllowance: number;

  @ApiProperty({ example: 6000 })
  @IsNotEmpty()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  epfEmployee: number;

  @ApiProperty({ example: 200 })
  @IsNotEmpty()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  professionalTax: number;
}

export class GenerateIndividualPayslipDto {
  @ApiProperty({ example: 'employee-uuid' })
  @IsNotEmpty()
  @IsString()
  employeeId: string;

  @ApiProperty({ example: 2026 })
  @IsNotEmpty()
  @IsNumber()
  year: number;

  @ApiProperty({ example: 10, description: 'Month (1-12)' })
  @IsNotEmpty()
  @IsNumber()
  @Min(1)
  @Max(12)
  month: number;

  @ApiProperty({ example: 31, required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(31)
  totalDays?: number;

  @ApiProperty({ example: 30, required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(31)
  paidDays?: number;

  @ApiProperty({ example: 50000 })
  @IsNotEmpty()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  basicSalary: number;

  @ApiProperty({ example: 20000, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  hra?: number;

  @ApiProperty({ example: true, required: false, default: false })
  @IsOptional()
  @IsBoolean()
  hraEnabled?: boolean;

  @ApiProperty({ example: 5000, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  da?: number;

  @ApiProperty({ example: true, required: false, default: false })
  @IsOptional()
  @IsBoolean()
  daEnabled?: boolean;

  @ApiProperty({ example: 1250, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  medicalAllowance?: number;

  @ApiProperty({ example: true, required: false, default: false })
  @IsOptional()
  @IsBoolean()
  medicalAllowanceEnabled?: boolean;

  @ApiProperty({ example: 3000, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  otherAllowance?: number;

  @ApiProperty({ example: true, required: false, default: false })
  @IsOptional()
  @IsBoolean()
  otherAllowanceEnabled?: boolean;

  @ApiProperty({ example: 6000, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  epf?: number;

  @ApiProperty({ example: 200, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  professionalTax?: number;

  @ApiProperty({ example: 1500, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  tds?: number;

  @ApiProperty({ example: 2, required: false, default: 0, description: 'Number of unapproved leave days (Loss of Pay)' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(31)
  lopDays?: number;

  @ApiProperty({ example: 4500, required: false, default: 0, description: 'Loss of Pay deduction amount' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  lopAmount?: number;

  @ApiProperty({ example: false, required: false, default: false })
  @IsOptional()
  @IsBoolean()
  finalize?: boolean;
}

export class BulkUploadPayrollRowDto {
  @ApiProperty({ example: 'EMP001' })
  @IsNotEmpty()
  @IsString()
  employeeCode: string;

  @ApiProperty({ example: 'John Doe', required: false })
  @IsOptional()
  @IsString()
  fullName?: string;

  @ApiProperty({ example: 50000 })
  @IsNotEmpty()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  basicSalary: number;

  @ApiProperty({ example: 20000, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  hra?: number;

  @ApiProperty({ example: 1600, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  conveyance?: number;

  @ApiProperty({ example: 5000, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  da?: number;

  @ApiProperty({ example: 1250, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  medicalAllowance?: number;

  @ApiProperty({ example: 0, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  specialAllowance?: number;

  @ApiProperty({ example: 0, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  otherAllowances?: number;

  @ApiProperty({ example: 6000, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  epfEmployee?: number;

  @ApiProperty({ example: 200, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  professionalTax?: number;

  @ApiProperty({ example: 0, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MAX_SALARY_AMOUNT)
  tds?: number;

  @ApiProperty({ example: 0, required: false, default: 0 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(31)
  lopDays?: number;
}

export class BulkUploadPayrollDto {
  @ApiProperty({ example: 2026 })
  @IsNotEmpty()
  @IsNumber()
  year: number;

  @ApiProperty({ example: 10, description: 'Month (1-12)' })
  @IsNotEmpty()
  @IsNumber()
  @Min(1)
  @Max(12)
  month: number;

  @ApiProperty({ required: false, description: 'Target Company ID (for Super Admin)' })
  @IsOptional()
  @IsString()
  companyId?: string;

  @ApiProperty({ type: [BulkUploadPayrollRowDto] })
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => BulkUploadPayrollRowDto)
  records: BulkUploadPayrollRowDto[];
}

export class FinalizeAllPayrollDto {
  @ApiProperty({ example: 2026 })
  @IsNotEmpty()
  @IsInt()
  @Min(2000)
  @Max(2100)
  year: number;

  @ApiProperty({ example: 10, description: 'Month (1-12)' })
  @IsNotEmpty()
  @IsInt()
  @Min(1)
  @Max(12)
  month: number;

  @ApiProperty({ required: false, description: 'Target Company ID (for Super Admin)' })
  @IsOptional()
  @IsString()
  companyId?: string;

  @ApiProperty({
    required: false,
    type: [String],
    description: 'Optional employee IDs or employee codes to explicitly exclude from this run (logged in audit)',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  skipEmployeeIds?: string[];
}

export class ReopenPayrollPeriodDto {
  @ApiProperty({ example: 'Correction required for newly onboarded employee salary structure' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(500)
  reason: string;
}

