/**
 * Naming convention for the Admin PC exchange files.
 *
 *   <PLATE>.data   (IN file written by IVIS, e.g. 8547.data)
 *   <PLATE>.res    (OUT file written by the lane, e.g. 12345BC.res)
 *
 * Client requirement: the file name is the vehicle number plate only. A later
 * inspection of the same plate overwrites the earlier IN file; the OUT watcher
 * guards against picking up a stale result by comparing the file's mtime with
 * the job's start time.
 *
 * parseOutFileName still accepts the earlier
 * <PLATE>-outfile-<YYYYMMDD>.res(.txt) names so files already on a rig work.
 */

/** Strips separators and upper-cases, the same normalisation ANPR applies. */
export function normalizePlateForFileName(plate: string): string {
  return plate.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/** YYYYMMDD for the given instant, in Oman local time. */
export function omanDateStamp(at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Muscat',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(at)
    .replace(/-/g, '');
}

export function buildInFileName(plate: string): string {
  return `${normalizePlateForFileName(plate)}.data`;
}

export function buildOutFileName(plate: string): string {
  return `${normalizePlateForFileName(plate)}.res`;
}

/**
 * Reads the plate (and, for legacy names, the day) out of an OUT file name.
 * Accepts `<PLATE>.res` and legacy `<PLATE>-outfile-<YYYYMMDD>.res(.txt)`.
 * Returns null for a name that does not match, which the watcher treats as
 * "not one of ours" rather than an error.
 */
export function parseOutFileName(
  fileName: string,
): { plate: string; date: string | null } | null {
  const match =
    /^([A-Za-z0-9]+)(?:-outfile-(\d{8}))?\.(?:res\.txt|res|txt)$/i.exec(
      fileName.trim(),
    );
  if (!match) return null;
  return { plate: match[1].toUpperCase(), date: match[2] ?? null };
}
