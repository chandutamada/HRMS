import { ApiProperty } from '@nestjs/swagger';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class CreateFeedDto {
  @ApiProperty({ enum: ['announcement', 'info', 'alert', 'birthday', 'system'] })
  @IsOptional()
  @IsIn(['announcement', 'info', 'alert', 'birthday', 'system'])
  type: 'announcement' | 'info' | 'alert' | 'birthday' | 'system' = 'announcement';

  @ApiProperty({ example: 'Holiday Notice' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(150)
  title: string;

  @ApiProperty({ example: 'Office will remain closed tomorrow.' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(2000)
  message: string;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  expires_at?: string | null;
}

export class SaveThoughtDto {
  @ApiProperty({ required: false, example: '2026-12-22' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  date?: string;

  @ApiProperty({ example: 'Consistency beats intensity.' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(500)
  thought: string;

  @ApiProperty({ required: false, example: 'Team HR' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  author?: string | null;
}
