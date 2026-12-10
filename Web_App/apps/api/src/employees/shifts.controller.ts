import {
  Controller,
  Get,
  Post,
  Put,
  Param,
  Body,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { EmployeesService } from './employees.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser, AuthenticatedUser } from '../common/decorators/current-user.decorator';
import { CreateShiftDto, UpdateShiftDto } from './dto/shift.dto';

@ApiTags('Shifts')
@Controller('shifts')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class ShiftsController {
  constructor(private readonly employeesService: EmployeesService) {}

  @Get()
  @ApiOperation({ summary: 'List all company shifts' })
  getShifts(@CurrentUser() user: AuthenticatedUser) {
    return this.employeesService.getShifts(user);
  }

  @Post()
  @Roles('SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER')
  @ApiOperation({ summary: 'Create new shift timing' })
  createShift(@Body() dto: CreateShiftDto, @CurrentUser() user: AuthenticatedUser) {
    return this.employeesService.createShift(dto, user);
  }

  @Put(':id')
  @Roles('SUPER_ADMIN', 'HR_ADMIN', 'HR_MANAGER')
  @ApiOperation({ summary: 'Update shift timing' })
  updateShift(@Param('id') id: string, @Body() dto: UpdateShiftDto, @CurrentUser() user: AuthenticatedUser) {
    return this.employeesService.updateShift(id, dto, user);
  }
}
