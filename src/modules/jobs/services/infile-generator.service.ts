import { Injectable, InternalServerErrorException } from '@nestjs/common';
import * as fs from 'fs/promises';
import * as path from 'path';
import { AppLogger } from '../../../common/logger/app.logger';
import { getUploadRoot } from '../../../common/utils/file-storage.util';
import { buildInFileName } from '../../../common/shared/files/inspection-file-name.util';
import { AdminPcLineMappingDao } from '../../database/dao/admin-pc-line-mapping.dao';
import { Job } from '../../database/entity/job.entity';

/** Tests requested in the IN file (static for now — mirrors the sample). */
const REQUESTED_TESTS = ['SSP', 'FWT', 'BDE', 'AGT', 'HLT', 'NOC', 'VEH'];

@Injectable()
export class InfileGeneratorService {
  private static readonly context = 'InfileGeneratorService';

  constructor(
    private readonly mappingDao: AdminPcLineMappingDao,
    private readonly logger: AppLogger,
  ) {}

  /**
   * Build the `[GenCarInfo]` IN file for a job and write it to the configured
   * IN folder (see resolveInDir). Returns the written file name + full path
   * (stored on the job). Throws if the file cannot be written.
   */
  async generateForJob(job: Job): Promise<{ name: string; path: string }> {
    const plate = job.vehicleRecord?.plate_number ?? `JOB-${job.job_id}`;
    const customer = job.customer;
    const record = job.vehicleRecord;

    const lines: Array<[string, string]> = [
      ['LicenceNo', plate],
      ['Address', 'Mr.'],
      ['Name', customer?.owner_name ?? ''],
      ['ZipCode', ''],
      ['City', ''],
      ['Street', ''],
      ['HouseNo', ''],
      ['ChassisNo', record?.chassis_no ?? ''],
      ['ModelCode', record?.vehicle_model ?? ''],
      ['Color', record?.vehicle_color ?? record?.plate_color ?? ''],
      ['ManufacYear', ''],
      ['Year', ''],
      ['Maker', record?.vehicle_make ?? ''],
      ['InspectorName', ''],
      ['VehicleCategory', ''],
      ['VehicleType', record?.vehicle_type ?? ''],
      ['ExhaustType', ''],
      ['InspectionNo', String(job.job_id)],
      ['Phone', ''],
      ['Mobile', customer?.owner_phone_number ?? ''],
      ['NumberOfAxles', '2'],
    ];
    for (let i = 1; i <= 8; i += 1)
      lines.push([`ParkingBrakePos_${i}`, i === 2 ? 'true' : 'false']);
    lines.push(['4WD', 'false']);
    lines.push(['Remark1', ''], ['Remark2', ''], ['Remark3', '']);
    for (const test of REQUESTED_TESTS)
      lines.push([`${test}_Status`, 'ToCheck']);

    const content =
      '[GenCarInfo]\r\n' +
      lines.map(([k, v]) => `${k}=${v}`).join('\r\n') +
      '\r\n';

    const dir = await this.resolveInDir(job);
    const name = buildInFileName(plate);
    const fullPath = path.join(dir, name);

    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(fullPath, content, 'utf8');
      this.logger.log(
        `IN file written: ${fullPath}`,
        InfileGeneratorService.context,
      );
    } catch (err) {
      // Surface the failure: a job must not move to In Progress when the lane
      // never received its IN file — the operator would wait for a result
      // that can never come.
      this.logger.error(
        `Failed to write IN file to ${fullPath}: ${(err as Error).message}`,
        (err as Error).stack,
        InfileGeneratorService.context,
      );
      throw new InternalServerErrorException(
        `Could not write the IN file to the configured folder (${dir}). Check that the folder exists and is reachable from the server.`,
      );
    }

    return { name, path: fullPath };
  }

  /**
   * IN folder, most specific first:
   *   per-line folder on the Admin PC mapping → Admin PC folder → Line folder
   *   → env IN_FILE_DIR → <uploadRoot>/in-files (dev only).
   */
  private async resolveInDir(job: Job): Promise<string> {
    if (job.admin_pc_id && job.line_id) {
      const [mapping] = await this.mappingDao.find({
        where: {
          admin_pc_id: job.admin_pc_id,
          line_id: job.line_id,
          is_deleted: false,
        },
      });
      const perLine = mapping?.in_file_path?.trim();
      if (perLine) return perLine;
    }
    const configured =
      job.adminPc?.in_file_path?.trim() || job.line?.in_file_path?.trim();
    if (configured) return configured;

    const fallback =
      process.env.IN_FILE_DIR?.trim() || path.join(getUploadRoot(), 'in-files');
    this.logger.warn(
      `No IN folder configured for job ${job.job_id} (admin PC ${job.admin_pc_id ?? 'none'}, line ${job.line_id ?? 'none'}) — writing to fallback ${fallback}`,
      InfileGeneratorService.context,
    );
    return fallback;
  }
}
