import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { APP_CONFIG, type AppConfig } from '../config/env.js';
import { ErrorCode } from '../common/errors/error-codes.js';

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
  async readyz(): Promise<ReadinessBody> {
    const ready = await this.prisma.isReady(this.config.dbReadyTimeoutMs);
    if (!ready) {
      throw new ServiceUnavailableException({
        code: ErrorCode.NOT_READY,
        message: '数据库不可用，服务未就绪',
      });
    }
    return { status: 'ready' };
  }
}
