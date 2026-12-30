import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { DailyHealthService, CommitmentType } from './daily-health.service';
import {
  DayRangeQueryDto,
  HealthGoalsDto,
  RangeQueryDto,
  SyncHealthDaysDto,
  SyncHealthEntriesDto,
} from './dto/daily-health.dto';

/**
 * "Saúde do dia a dia" — the logged-in patient's own daily health data.
 * Not under /health: that path is the Railway healthcheck.
 *
 * Patient-only and always scoped to the caller's own id: doctors get no
 * access here (sharing with doctors is a later, consent-based feature).
 */
@ApiTags('Daily health')
@Controller('daily-health')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('JWT-auth')
export class DailyHealthController {
  constructor(private readonly service: DailyHealthService) {}

  private patientId(user: any): string {
    if (user?.type !== 'patient' || !user?.userId) {
      throw new ForbiddenException('Disponível apenas para pacientes.');
    }
    return user.userId;
  }

  @Get('entries')
  @ApiOperation({ summary: 'Registros manuais (água, peso, sono, exercício) no intervalo' })
  listEntries(@CurrentUser() user: any, @Query() q: RangeQueryDto) {
    return this.service.listEntries(this.patientId(user), q.from, q.to);
  }

  @Post('entries')
  @ApiOperation({ summary: 'Envia registros criados no app (idempotente por clientId)' })
  syncEntries(@CurrentUser() user: any, @Body() body: SyncHealthEntriesDto) {
    return this.service.syncEntries(this.patientId(user), body);
  }

  @Delete('entries/:clientId')
  @ApiOperation({ summary: 'Exclui um registro manual' })
  deleteEntry(@CurrentUser() user: any, @Param('clientId') clientId: string) {
    return this.service.deleteEntry(this.patientId(user), clientId);
  }

  @Get('goals')
  @ApiOperation({ summary: 'Metas diárias do paciente' })
  getGoals(@CurrentUser() user: any) {
    return this.service.getGoals(this.patientId(user));
  }

  @Put('goals')
  @ApiOperation({ summary: 'Atualiza as metas diárias' })
  setGoals(@CurrentUser() user: any, @Body() body: HealthGoalsDto) {
    return this.service.setGoals(this.patientId(user), body);
  }

  @Get('days')
  @ApiOperation({ summary: 'Resumos diários vindos do celular/relógio' })
  listDays(@CurrentUser() user: any, @Query() q: DayRangeQueryDto) {
    return this.service.listDays(this.patientId(user), q.from, q.to);
  }

  @Put('days')
  @ApiOperation({ summary: 'Grava resumos diários do celular/relógio (upsert por dia)' })
  syncDays(@CurrentUser() user: any, @Body() body: SyncHealthDaysDto) {
    return this.service.syncDays(this.patientId(user), body);
  }

  @Get('commitments')
  @ApiOperation({ summary: 'Consultas e exames do paciente no intervalo, com presença' })
  listCommitments(@CurrentUser() user: any, @Query() q: RangeQueryDto) {
    return this.service.listCommitments(this.patientId(user), q.from, q.to);
  }

  @Post('commitments/:type/:id/attendance')
  @ApiOperation({ summary: 'Paciente confirma que compareceu' })
  @ApiParam({ name: 'type', enum: ['appointment', 'exam'] })
  confirmAttendance(
    @CurrentUser() user: any,
    @Param('type') type: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.setAttendance(this.patientId(user), this.commitmentType(type), id, true);
  }

  @Delete('commitments/:type/:id/attendance')
  @ApiOperation({ summary: 'Desfaz a confirmação de presença' })
  @ApiParam({ name: 'type', enum: ['appointment', 'exam'] })
  undoAttendance(
    @CurrentUser() user: any,
    @Param('type') type: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.setAttendance(this.patientId(user), this.commitmentType(type), id, false);
  }

  private commitmentType(type: string): CommitmentType {
    if (type !== 'appointment' && type !== 'exam') {
      throw new BadRequestException('Tipo de compromisso inválido.');
    }
    return type;
  }
}
