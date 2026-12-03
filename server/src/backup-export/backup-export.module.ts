import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { BackupExportController } from './backup-export.controller.js';
import { BackupExportService } from './backup-export.service.js';
import { BACKUP_EXPORT_CLOCK, BACKUP_WORKER_CLIENT } from './backup-export.types.js';
import { HttpBackupWorkerClient } from './backup-worker.client.js';

@Module({
  imports: [AuthModule],
  controllers: [BackupExportController],
  providers: [
    BackupExportService,
    HttpBackupWorkerClient,
    { provide: BACKUP_WORKER_CLIENT, useExisting: HttpBackupWorkerClient },
    { provide: BACKUP_EXPORT_CLOCK, useValue: () => new Date() },
  ],
  exports: [BackupExportService],
})
export class BackupExportModule {}
