import { Injectable } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import * as fs from 'fs/promises';
import * as path from 'path';
import { AppLogger } from '../../../common/logger/app.logger';
import {
  deriveOverallResult,
  parseIni,
} from '../../../common/shared/files/ini-parser.util';
import {
  normalizePlateForFileName,
  parseOutFileName,
} from '../../../common/shared/files/inspection-file-name.util';
import { AdminPcLineMappingDao } from '../../database/dao/admin-pc-line-mapping.dao';
import { AdminPcDao } from '../../database/dao/admin-pc.dao';
import { JobDao } from '../../database/dao/job.dao';
import { LineDao } from '../../database/dao/line.dao';

/**
 * Allowance for clock drift between this server and the Admin PC share when
 * comparing an OUT file's mtime with the job's start time.
 */
const STALE_RESULT_GRACE_MS = 2 * 60 * 1000;

/**
 * Watches each Admin PC's OUT folder (configured in Configuration → Admin PC
 * Set-up) for result files, parses the INI, matches the job by plate
 * (`LicenceNo`), and stores the parsed sections + overall result on the job.
 * Mirrors the ANPR FTP-watcher pattern (interval poll + processed-file cursor).
 * Disable with `OUT_FILE_WATCH_DISABLED=true`.
 */
@Injectable()
export class OutfileWatcherService {
  private static readonly context = 'OutfileWatcherService';
  private readonly processed = new Set<string>();

  constructor(
    private readonly adminPcDao: AdminPcDao,
    private readonly mappingDao: AdminPcLineMappingDao,
    private readonly lineDao: LineDao,
    private readonly jobDao: JobDao,
    private readonly logger: AppLogger,
  ) {}

  @Interval(5000)
  async tick(): Promise<void> {
    if (process.env.OUT_FILE_WATCH_DISABLED === 'true') return;
    try {
      for (const dir of await this.collectOutDirs()) {
        await this.scanFolder(dir);
      }
    } catch (err) {
      this.logger.warn(
        `OUT watcher cycle failed: ${(err as Error).message}`,
        OutfileWatcherService.context,
      );
    }
  }

  /**
   * Every configured OUT folder: Admin PC folders, per-line folders on the
   * Admin PC ↔ Line mapping, and Line folders. De-duplicated case-insensitively
   * (Windows/UNC paths).
   */
  private async collectOutDirs(): Promise<string[]> {
    const [pcs, mappings, lines] = await Promise.all([
      this.adminPcDao.find({ where: { is_deleted: false } }),
      this.mappingDao.find({ where: { is_deleted: false } }),
      this.lineDao.find({ where: { is_deleted: false } }),
    ]);
    const seen = new Map<string, string>();
    for (const raw of [
      ...pcs.map((p) => p.out_file_path),
      ...mappings.map((m) => m.out_file_path),
      ...lines.map((l) => l.out_file_path),
    ]) {
      const dir = raw?.trim();
      if (dir && !seen.has(dir.toLowerCase())) seen.set(dir.toLowerCase(), dir);
    }
    return [...seen.values()];
  }

  private async scanFolder(dir: string): Promise<void> {
    let files: string[];
    try {
      files = await fs.readdir(dir);
    } catch {
      return; // folder not reachable (common in dev) — skip silently
    }

    for (const file of files) {
      if (!/\.(res\.txt|txt|res)$/i.test(file)) continue;
      const fullPath = path.join(dir, file);
      try {
        // Files are named by plate only, so the lane rewrites the same name for
        // every inspection of a vehicle. Keying on mtime lets a rewritten file
        // be picked up again.
        const stat = await fs.stat(fullPath);
        const key = `${dir}:${file}:${stat.mtimeMs}`;
        if (this.processed.has(key)) continue;

        const content = await fs.readFile(fullPath, 'utf8');
        const parsed = parseIni(content);
        const plate = parsed['GenCarInfo']?.['LicenceNo']?.trim();
        if (!plate) {
          this.processed.add(key);
          continue;
        }

        // <PLATE>.res is the agreed convention, and the
        // name is checked against the file's own LicenceNo when it follows it.
        // A mismatch means the file was renamed or copied over another and its
        // result would be attributed to the wrong vehicle, so it is refused.
        //
        // A non-conforming name is NOT refused: the rig writes these files and
        // does not always follow the convention (the vendor's own samples do
        // not), and discarding a real inspection result over a filename would
        // lose work that cannot be recovered. It is logged instead.
        const named = parseOutFileName(file);
        if (named) {
          if (named.plate !== normalizePlateForFileName(plate)) {
            this.logger.warn(
              `OUT file ${file} is named for plate ${named.plate} but contains ${plate} — skipped, resolve the mismatch before it is attributed`,
              OutfileWatcherService.context,
            );
            this.processed.add(key);
            continue;
          }
        } else {
          this.logger.log(
            `OUT file ${file} does not follow <PLATE>.res — processed on its LicenceNo (${plate})`,
            OutfileWatcherService.context,
          );
        }

        const candidates = await this.jobDao
          .createQueryBuilder('job')
          .leftJoinAndSelect('job.vehicleRecord', 'vr')
          .where('job.is_deleted = false')
          .andWhere('job.status = :status', { status: 'In Progress' })
          // Compare plates ignoring spaces/dashes/case, so "12345 BC" in our
          // records matches "12345BC" written back by the lane.
          .andWhere(
            "UPPER(REGEXP_REPLACE(vr.plate_number, '[^A-Za-z0-9]', '', 'g')) = :plate",
            { plate: normalizePlateForFileName(plate) },
          )
          .orderBy('job.created_at', 'DESC')
          .getMany();

        if (candidates.length === 0) continue; // not started yet — retry next cycle

        // Two in-progress jobs for one plate cannot be told apart by plate, and
        // guessing the newest would attach the result to the wrong inspection.
        // That is survivable while the mistake stays local, but this result is
        // also pushed to the provider, where it completes a booking and cannot
        // be withdrawn — so an ambiguous file is left for an operator instead.
        if (candidates.length > 1) {
          this.logger.warn(
            `OUT file ${file} matches ${candidates.length} in-progress jobs for plate ${plate} (${candidates.map((j) => `#J${j.job_id}`).join(', ')}) — skipped, resolve the duplicate before it can be attributed`,
            OutfileWatcherService.context,
          );
          this.processed.add(key);
          continue;
        }

        const job = candidates[0];

        // A file older than the job's start is the previous inspection's result
        // for this plate (same file name), not this one's — wait for the lane
        // to write the new result.
        if (
          job.started_at &&
          stat.mtimeMs <
            new Date(job.started_at).getTime() - STALE_RESULT_GRACE_MS
        ) {
          continue;
        }

        job.test_results = parsed;
        job.outfile_name = file;
        job.outfile_path = fullPath;
        const overall = deriveOverallResult(parsed);
        if (overall) job.overall_result = overall;
        await this.jobDao.save(job);
        this.processed.add(key);
        this.logger.log(
          `OUT file processed for plate ${plate} → job ${job.id} (${overall ?? 'no result'})`,
          OutfileWatcherService.context,
        );
      } catch (err) {
        this.logger.warn(
          `Failed to process OUT file ${fullPath}: ${(err as Error).message}`,
          OutfileWatcherService.context,
        );
      }
    }
  }
}
