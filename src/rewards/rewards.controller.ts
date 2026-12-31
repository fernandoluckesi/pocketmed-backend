import {
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { THROTTLE_AUTH, THROTTLE_EMAIL } from '../common/throttler.config';
import { TransactionsQueryDto } from './dto/rewards.dto';
import { RewardsService } from './rewards.service';

/**
 * Hispora Benefícios — the logged-in patient's points. There is deliberately
 * no "earn points" endpoint: POST /rewards/sync takes no body and the server
 * decides from its own data.
 */
@ApiTags('Rewards')
@Controller('rewards')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('JWT-auth')
export class RewardsController {
  constructor(private readonly rewards: RewardsService) {}

  private patientId(user: any): string {
    if (user?.type !== 'patient' || !user?.userId) {
      throw new ForbiddenException('Disponível apenas para pacientes.');
    }
    return user.userId;
  }

  @Post('sync')
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @SkipThrottle({ [THROTTLE_EMAIL]: true, [THROTTLE_AUTH]: true })
  @ApiOperation({ summary: 'Avalia ações elegíveis e devolve o resumo (sem corpo)' })
  sync(@CurrentUser() user: any) {
    return this.rewards.sync(this.patientId(user));
  }

  @Get('summary')
  @ApiOperation({ summary: 'Saldo, desafios e como ganhar pontos' })
  summary(@CurrentUser() user: any) {
    return this.rewards.summary(this.patientId(user));
  }

  @Get('transactions')
  @ApiOperation({ summary: 'Histórico de pontos (paginado)' })
  transactions(@CurrentUser() user: any, @Query() q: TransactionsQueryDto) {
    return this.rewards.listTransactions(this.patientId(user), q.page, q.limit);
  }
}
