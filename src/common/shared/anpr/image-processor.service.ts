import * as fs from 'fs';
import sharp from 'sharp';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { Injectable } from '@nestjs/common';
import { ProcessedAnprImagesDto } from '../../interfaces/anpr.interface';
import { getUploadRoot } from '../../utils/file-storage.util';

/**
 * Finds the plate, full-vehicle and composite pictures among the parts a
 * camera sent. Hikvision's documented names are licensePlatePicture.jpg and
 * detectionPicture.jpg, but firmware varies in case and naming (vehiclePicture,
 * plate.jpg, pId-1.jpg …), and an exact-name match silently dropped them.
 *
 *  1. Known names, case-insensitive.
 *  2. Otherwise by keyword: "plate" → plate; "detection"/"vehicle"/"scene"/
 *     "background"/"full" → full vehicle.
 *  3. Otherwise, of the unclaimed pictures, the smallest is taken as the
 *     plate crop and the largest as the full-vehicle picture.
 */
export function pickAnprPictures(files: Record<string, Buffer>): {
  plate?: Buffer;
  scene?: Buffer;
  composite?: Buffer;
} {
  // Every non-XML part is a candidate; a part that is not really an image is
  // rejected later when it fails to decode.
  const entries = Object.entries(files).filter(
    ([name, buf]) => buf?.length > 0 && !/\.xml$/i.test(name),
  );
  const base = (n: string) => n.toLowerCase().replace(/\.[^.]+$/, '');
  const find = (test: (b: string) => boolean) =>
    entries.find(([n]) => test(base(n)));

  const composite = find(
    (b) => b === 'compositepicture' || b.includes('composite'),
  );
  let plate =
    find((b) => b === 'licenseplatepicture') ??
    find((b) => b.includes('plate'));
  let scene =
    find((b) => b === 'detectionpicture') ??
    find((b) =>
      ['detection', 'vehicle', 'scene', 'background', 'full'].some((k) =>
        b.includes(k),
      ),
    );

  if (!plate || !scene) {
    const claimed = new Set([plate?.[0], scene?.[0], composite?.[0]]);
    const rest = entries
      .filter(([n]) => !claimed.has(n))
      .sort((a, b) => a[1].length - b[1].length);
    if (!plate && !scene && rest.length >= 2) {
      plate = rest[0];
      scene = rest[rest.length - 1];
    } else if (!scene && rest.length) {
      scene = rest[rest.length - 1];
    } else if (!plate && rest.length) {
      plate = rest[0];
    }
  }

  // A camera that only sends a composite still gives us a full-vehicle view.
  return {
    plate: plate?.[1],
    scene: (scene ?? composite)?.[1],
    composite: composite?.[1],
  };
}

@Injectable()
export class ImageProcessorService {
  async compressAnprImages(
    files: Record<string, Buffer>,
  ): Promise<ProcessedAnprImagesDto> {
    const {
      plate: plateInput,
      scene: sceneInput,
      composite: compositeInput,
    } = pickAnprPictures(files);

    const [plateImage, sceneImage, compositeImage] = await Promise.all([
      this.compressToJpeg50(plateInput),
      this.compressToJpeg50(sceneInput),
      this.compressToJpeg50(compositeInput),
    ]);

    return {
      plateImage,
      sceneImage,
      compositeImage,
    };
  }

  private async compressToJpeg50(input?: Buffer): Promise<Buffer | undefined> {
    if (!input) {
      return undefined;
    }
    try {
      return await sharp(input).jpeg({ quality: 50 }).toBuffer();
    } catch {
      // Not a decodable picture — drop it rather than fail the whole capture.
      return undefined;
    }
  }

  async saveCompressedImages(
    files: Record<string, Buffer>,
    plateNumber: string,
  ): Promise<{ plateImagePath?: string; sceneImagePath?: string }> {
    const compressed = await this.compressAnprImages(files);
    const paths: { plateImagePath?: string; sceneImagePath?: string } = {};

    const uploadDir = getUploadRoot();
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }

    const safePlate =
      (plateNumber || 'UNKNOWN').replace(/[^A-Za-z0-9]/g, '') || 'UNKNOWN';
    const uniqueName = (suffix: string) =>
      `${safePlate}_${Date.now()}_${randomBytes(4).toString('hex')}_${suffix}.jpg`;

    if (compressed.plateImage) {
      const filename = uniqueName('plate');
      fs.writeFileSync(path.join(uploadDir, filename), compressed.plateImage);
      paths.plateImagePath = `/uploads/${filename}`;
    }

    if (compressed.sceneImage) {
      const filename = uniqueName('scene');
      fs.writeFileSync(path.join(uploadDir, filename), compressed.sceneImage);
      paths.sceneImagePath = `/uploads/${filename}`;
    }

    return paths;
  }
}
