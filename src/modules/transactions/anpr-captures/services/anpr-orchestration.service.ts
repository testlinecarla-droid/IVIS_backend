import { Injectable } from '@nestjs/common';
import { AppLogger } from '../../../../common/logger/app.logger';
import { generateSnowflakeId } from '../../../../common/shared/snowflakeIdGeneration';

import { RopVerificationStatus } from 'src/common/enums/common.enums';

import { VehicleDao } from '../../../database/dao/vehicle.dao';
import { VehicleRecordDao } from '../../../database/dao/vehicle-record.dao';
import { RopVerificationDao } from '../../../database/dao/rop-verification.dao';
import { AnprCaptureDao } from '../../../database/dao/anpr-capture.dao';
import { CameraDao } from '../../../database/dao/camera.dao';
import { RopApiClientService } from '../../../../common/integrations/rop/rop-api-client.service';

import { AnprCapture } from '../../../database/entity/anpr-capture.entity';
import { CaptureValidationService } from './capture-validation.service';
import { omanDayRange } from '../../../../common/utils/util';
import {
  applyRopVerificationAuditContext,
  clearRopVerificationAuditContext,
  EMPTY_ROP_VERIFICATION_AUDIT,
  snapshotRopVerification,
} from '../../../../common/audit/rop-verification-audit';

const SYSTEM_ACTOR = 'anpr-system';
const normalizePlate = (v: string | null | undefined): string =>
  (v ?? '').replace(/\s+/g, '').toUpperCase();

@Injectable()
export class AnprOrchestrationService {
  private static readonly context = 'AnprOrchestrationService';

  constructor(
    private readonly logger: AppLogger,
    private readonly vehicleDao: VehicleDao,
    private readonly vehicleRecordDao: VehicleRecordDao,
    private readonly ropVerificationDao: RopVerificationDao,
    private readonly anprCaptureDao: AnprCaptureDao,
    private readonly ropApiClient: RopApiClientService,
    private readonly captureValidation: CaptureValidationService,
    private readonly cameraDao: CameraDao,
  ) {}

  runPostCapture(anprCapture: AnprCapture): void {
    this.executePostCapture(anprCapture).catch((err: Error) => {
      this.logger.error(
        `[Orchestration] Unhandled failure for plate ${anprCapture.plate_number}: ${err.message}`,
        err.stack,
        AnprOrchestrationService.context,
      );
    });
  }

  private async executePostCapture(anprCapture: AnprCapture): Promise<void> {
    const plate = anprCapture.plate_number;
    this.logger.log(
      `[Orchestration] Starting post-capture pipeline for plate: ${plate}`,
      AnprOrchestrationService.context,
    );

    // ─── Step 1: Vehicle master (master.vehicles) upsert by plate code ───
    let vehicleMasterId: string | undefined;
    try {
      let vehicle = await this.vehicleDao.findByCode(plate);
      if (!vehicle) {
        const nextId = await this.vehicleDao.getNextVehicleId();
        vehicle = this.vehicleDao.create({
          id: generateSnowflakeId(),
          vehicle_id: nextId,
          name: plate,
          code: plate,
          status: 'Active',
          created_by: 'anpr-system',
        });
        vehicle = await this.vehicleDao.save(vehicle);
        this.logger.log(
          `[Orchestration] Vehicle master created: ${vehicle.id}`,
          AnprOrchestrationService.context,
        );
      }
      vehicleMasterId = vehicle.id;
    } catch (err) {
      this.logger.warn(
        `[Orchestration] Vehicle master upsert failed for ${plate}: ${(err as Error).message}`,
        AnprOrchestrationService.context,
      );
    }

    // ─── Step 2: VehicleRecord (transaction.vehicle_records) upsert by plate ───
    try {
      let record = await this.vehicleRecordDao.findByPlateNumber(plate);
      if (!record) {
        const nextId = await this.vehicleRecordDao.getNextVehicleRecordId();
        record = this.vehicleRecordDao.create({
          id: generateSnowflakeId(),
          vehicle_record_id: nextId,
          plate_number: plate,
          vehicle_master_id: vehicleMasterId ?? null,
          created_by: 'anpr-system',
        });
        record = await this.vehicleRecordDao.save(record);
        this.logger.log(
          `[Orchestration] VehicleRecord created: ${record.id}`,
          AnprOrchestrationService.context,
        );
      } else if (vehicleMasterId && !record.vehicle_master_id) {
        record.vehicle_master_id = vehicleMasterId;
        record = await this.vehicleRecordDao.save(record);
      }
    } catch (err) {
      this.logger.warn(
        `[Orchestration] VehicleRecord upsert failed for ${plate}: ${(err as Error).message}`,
        AnprOrchestrationService.context,
      );
    }

    // ─── Step 3a: ROP turned off for the capturing camera ────────────────
    // No ROP lookup. A 'Skipped' verification is recorded so the ROP screens
    // show why there is no data, and the capture continues down the same
    // path a verified one takes (validated, appointment queued).
    if (await this.isRopDisabledForCamera(anprCapture.camera_id)) {
      await this.recordRopSkipped(anprCapture);
      return;
    }

    // ─── Step 3: ROP API fetch + save rop_verification ───────────────────
    // Status rules:
    //   • API data + plate matches capture → Fetched → auto-validate the capture
    //     (enrich vehicle record, flip capture to Validated, queue appointment).
    //   • API data but plate mismatch      → Failed (does not correspond).
    //   • API not configured (no data)     → Pending (no real API yet).
    //   • API throws                       → Failed.
    try {
      // Reuse an existing on-file RopVerification for this plate (e.g. saved
      // earlier from a walk-in plate lookup) instead of refetching from ROP —
      // ownership/registration data doesn't change intraday, and reusing the
      // same row (rather than inserting a second one) is what lets a walk-in
      // appointment's rop_verification_id stay valid after real arrival.
      //
      // Bounded to the capture's own day, which is what "intraday" above always
      // meant: the same car returning next week is a new visit and must be
      // verified again, not answered with a record whose insurance and expiry
      // dates have since moved on.
      const onFile = await this.ropVerificationDao.findLatestByRegNo(
        plate,
        omanDayRange(anprCapture.capture_time ?? new Date()),
      );
      const ropResult = onFile
        ? {
            owner_name: onFile.owner_name,
            owner_phone: onFile.owner_phone,
            mulkiya_id: onFile.mulkiya_id,
            vehicle_make: onFile.vehicle_make,
            vehicle_model: onFile.vehicle_model,
            plate_color: onFile.plate_color,
            vehicle_color: onFile.vehicle_color,
            vehicle_type: onFile.vehicle_type,
            reg_no: onFile.reg_no,
            chassis_no: onFile.chassis_no,
            insurance: onFile.insurance,
            reg_expiry: onFile.reg_expiry,
            raw_response: onFile.raw_response ?? undefined,
          }
        : await this.ropApiClient.fetchByPlate(plate);
      const plateMatches =
        ropResult != null &&
        normalizePlate(ropResult.reg_no) === normalizePlate(plate);

      let status: RopVerificationStatus;
      if (ropResult == null) {
        status = RopVerificationStatus.PENDING;
      } else if (plateMatches) {
        status = RopVerificationStatus.VALIDATED; // 'Fetched'
      } else {
        this.logger.warn(
          `[Orchestration] ROP plate mismatch for capture ${anprCapture.id}: capture=${plate} rop=${ropResult.reg_no}`,
          AnprOrchestrationService.context,
        );
        status = RopVerificationStatus.FAILED;
      }

      let savedRop;
      if (onFile) {
        // Reuse the existing row — just backfill its anpr_capture_id if this
        // is the first real capture to reference it (walk-in-originated rows
        // start with anpr_capture_id null).
        const before = snapshotRopVerification(onFile, plate);
        const merged = this.ropVerificationDao.merge(onFile, {
          anpr_capture_id: onFile.anpr_capture_id ?? anprCapture.id,
          fetch_status: status,
        });
        applyRopVerificationAuditContext(
          onFile.id,
          before,
          snapshotRopVerification(merged, plate),
        );
        try {
          savedRop = await this.ropVerificationDao.save(merged);
        } finally {
          clearRopVerificationAuditContext();
        }
      } else {
        const ropEntity = this.ropVerificationDao.create({
          id: generateSnowflakeId(),
          rop_verification_id:
            await this.ropVerificationDao.getNextRopVerificationId(),
          anpr_capture_id: anprCapture.id,
          owner_name: ropResult?.owner_name,
          // The owner/driver/mulkiya and colour fields were previously mapped
          // by the client but never written here, so they sat in raw_response
          // while their own columns stayed empty — and every screen reading
          // the columns showed blanks for data we already had.
          owner_phone: ropResult?.owner_phone,
          // Driver details are deliberately not stored. ROP registers a
          // vehicle and its owner; whoever is driving it today is not on that
          // record, so anything a feed returns under those names is not
          // authoritative and would present a guess as a government fact.
          mulkiya_id: ropResult?.mulkiya_id,
          vehicle_make: ropResult?.vehicle_make,
          vehicle_model: ropResult?.vehicle_model,
          plate_color: ropResult?.plate_color,
          vehicle_color: ropResult?.vehicle_color,
          vehicle_type: ropResult?.vehicle_type,
          reg_no: ropResult?.reg_no ?? plate,
          chassis_no: ropResult?.chassis_no,
          insurance: ropResult?.insurance,
          reg_expiry: ropResult?.reg_expiry,
          fetch_status: status,
          raw_response: ropResult?.raw_response ?? null,
          fetched_at: ropResult != null ? new Date() : null,
          created_by: SYSTEM_ACTOR,
        });
        applyRopVerificationAuditContext(
          ropEntity.id,
          EMPTY_ROP_VERIFICATION_AUDIT,
          snapshotRopVerification(ropEntity, plate),
        );
        try {
          savedRop = await this.ropVerificationDao.save(ropEntity);
        } finally {
          clearRopVerificationAuditContext();
        }
      }

      // Fetched → validate the capture + queue the appointment (combined data).
      if (status === RopVerificationStatus.VALIDATED) {
        await this.captureValidation.applyRopFetched(
          anprCapture,
          savedRop,
          SYSTEM_ACTOR,
        );
      }
      this.logger.log(
        `[Orchestration] ROP verification saved (${status}) for capture: ${anprCapture.id}`,
        AnprOrchestrationService.context,
      );
    } catch (err) {
      this.logger.warn(
        `[Orchestration] ROP fetch/save failed for ${plate}: ${(err as Error).message}`,
        AnprOrchestrationService.context,
      );
      // Record the failed attempt so the ROP verification tab reflects it; the
      // capture itself stays 'Pending' (not validated).
      try {
        const nextRopId =
          await this.ropVerificationDao.getNextRopVerificationId();
        const failedVerification = this.ropVerificationDao.create({
          id: generateSnowflakeId(),
          rop_verification_id: nextRopId,
          anpr_capture_id: anprCapture.id,
          reg_no: plate,
          fetch_status: RopVerificationStatus.FAILED,
          created_by: SYSTEM_ACTOR,
        });
        applyRopVerificationAuditContext(
          failedVerification.id,
          EMPTY_ROP_VERIFICATION_AUDIT,
          snapshotRopVerification(failedVerification, plate),
        );
        try {
          await this.ropVerificationDao.save(failedVerification);
        } finally {
          clearRopVerificationAuditContext();
        }
        // Capture is NOT stamped on failure — only a successful fetch updates it.
      } catch (saveErr) {
        this.logger.warn(
          `[Orchestration] Failed to persist Failed ROP verification for ${plate}: ${(saveErr as Error).message}`,
          AnprOrchestrationService.context,
        );
      }
    }

    // NOTE: No customer is created here. A customer is created only when the
    // appointment is processed with real customer details on the Appointments
    // page (see AppointmentService.syncCustomerFromAppointment). ANPR only
    // resolves the vehicle / vehicle-record and ROP verification.

    this.logger.log(
      `[Orchestration] Post-capture pipeline complete for plate: ${plate} (awaiting validation)`,
      AnprOrchestrationService.context,
    );
  }

  private async isRopDisabledForCamera(
    cameraId: string | null | undefined,
  ): Promise<boolean> {
    if (!cameraId) return false;
    try {
      const camera = await this.cameraDao.findOne({
        where: { id: cameraId },
        select: { id: true, rop_enabled: true },
      });
      return camera?.rop_enabled === false;
    } catch (err) {
      this.logger.warn(
        `[Orchestration] Could not read ROP setting for camera ${cameraId}: ${(err as Error).message}`,
        AnprOrchestrationService.context,
      );
      return false;
    }
  }

  private async recordRopSkipped(anprCapture: AnprCapture): Promise<void> {
    const plate = anprCapture.plate_number;
    try {
      const skipped = this.ropVerificationDao.create({
        id: generateSnowflakeId(),
        rop_verification_id:
          await this.ropVerificationDao.getNextRopVerificationId(),
        anpr_capture_id: anprCapture.id,
        reg_no: plate,
        fetch_status: RopVerificationStatus.SKIPPED,
        created_by: SYSTEM_ACTOR,
      });
      applyRopVerificationAuditContext(
        skipped.id,
        EMPTY_ROP_VERIFICATION_AUDIT,
        snapshotRopVerification(skipped, plate),
      );
      let saved;
      try {
        saved = await this.ropVerificationDao.save(skipped);
      } finally {
        clearRopVerificationAuditContext();
      }
      await this.captureValidation.applyRopFetched(
        anprCapture,
        saved,
        SYSTEM_ACTOR,
      );
      this.logger.log(
        `[Orchestration] ROP disabled for camera ${anprCapture.camera_id} — verification skipped for ${plate}`,
        AnprOrchestrationService.context,
      );
    } catch (err) {
      this.logger.warn(
        `[Orchestration] Failed to record skipped ROP for ${plate}: ${(err as Error).message}`,
        AnprOrchestrationService.context,
      );
    }
  }
}
