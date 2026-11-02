import { Controller, Get, Inject } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { NotReadyException } from '../common/errors/not-ready.exception.js';
import { Public } from '../auth/session.guard.js';

interface LivenessBody {
  status: 'ok';
}

interface ReadinessBody {
  status: 'ready';
}

@Controller()
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * 存活探针：只表明进程还在，不检查依赖。
   * 数据库挂了这里也必须 200，否则编排器会把能自救的进程反复重启。
   */
  @Get('healthz')
  @Public()
  healthz(): LivenessBody {
    return { status: 'ok' };
  }

  /**
   * 就绪探针：确认能接业务流量，包含数据库连通性。
   * 不就绪返回 503；不做任何修复动作，也不触发迁移。
   *
   * 时间预算来自 DB_READY_TIMEOUT_MS（默认 2000ms），不写死在代码里——
   * 不同环境网络与数据库负载不同，预算必须可调且可测（spec_01 第 6.1 节）。
   */
  @Get('readyz')
  @Public()
  async readyz(): Promise<ReadinessBody> {
    const ready = await this.prisma.isReady(this.config.dbReadyTimeoutMs);
    if (!ready) {
      // 用专用类型而不是裸 503：异常出口据此把它当作「预期内的探针失败」只记一行，
      // 其他依赖的 503 仍要留下诊断链，见 src/common/errors/not-ready.exception.ts。
      throw new NotReadyException();
    }
    return { status: 'ready' };
  }
}
