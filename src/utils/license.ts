/**
 * Offline License & 10-Minute Demo Manager for COCESKI PA STUDIO v3
 */

export const DEMO_DURATION_MS = 10 * 60 * 1000; // 10 minutes
export const LICENSE_STORAGE_KEY = 'coceski_license_code_v1';
export const DEMO_START_STORAGE_KEY = 'coceski_demo_started_at_v1';

const VALID_LICENSE_CODES = new Set<string>([
  'COCESKI-PA-7K2Q-9X4M',
  'COCESKI-PA-3M8N-2Z7P',
  'COCESKI-PA-9Q4R-5T8K',
  'COCESKI-PA-2D6F-8H3J',
  'COCESKI-PA-5V9B-1N4M',
  'COCESKI-PA-8K3P-7Q2D',
  'COCESKI-PA-4T7X-9M5R',
  'COCESKI-PA-6H2J-3F8N',
  'COCESKI-PA-1P9M-4K7Z',
  'COCESKI-PA-7Z3X-8Q6T',
  'COCESKI-PA-2R5N-9B4V',
  'COCESKI-PA-9F8H-3J2K',
  'COCESKI-PA-3Q7M-5P9D',
  'COCESKI-PA-8T2R-6N4B',
  'COCESKI-PA-5M9K-1X7Q',
  'COCESKI-PA-4J6D-8Z3P',
  'COCESKI-PA-7B2V-9H5N',
  'COCESKI-PA-2K8Q-3M6F',
  'COCESKI-PA-9X4T-7R2J',
  'COCESKI-PA-3H5P-8D9M',
  'COCESKI-PA-6N2B-4Q7K',
  'COCESKI-PA-8M3Z-9F5X',
  'COCESKI-PA-1D7R-2T8P',
  'COCESKI-PA-5Q9J-3K6H',
  'COCESKI-PA-7P4N-8B2M',
  'COCESKI-PA-2X6T-9Z3D',
  'COCESKI-PA-4F8M-1R7Q',
  'COCESKI-PA-9K5H-6J2N',
  'COCESKI-PA-3B7D-8P4T',
  'COCESKI-PA-6Q2Z-9M5K',
]);

export function normalizeLicenseCode(raw: string): string {
  return (raw || '').trim().toUpperCase().replace(/\s+/g, '');
}

export function isValidLicenseCode(raw: string): boolean {
  const normalized = normalizeLicenseCode(raw);
  return VALID_LICENSE_CODES.has(normalized);
}

export function getSavedLicenseCode(): string | null {
  try {
    const saved = localStorage.getItem(LICENSE_STORAGE_KEY);
    if (saved && isValidLicenseCode(saved)) {
      return normalizeLicenseCode(saved);
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function saveLicenseCode(raw: string): string | null {
  const normalized = normalizeLicenseCode(raw);
  if (!isValidLicenseCode(normalized)) return null;
  try {
    localStorage.setItem(LICENSE_STORAGE_KEY, normalized);
  } catch {
    // ignore storage errors
  }
  return normalized;
}

export function getOrInitDemoStartTime(): number {
  try {
    const raw = localStorage.getItem(DEMO_START_STORAGE_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
    const now = Date.now();
    localStorage.setItem(DEMO_START_STORAGE_KEY, String(now));
    return now;
  } catch {
    return Date.now();
  }
}

export function formatRemainingTime(ms: number): string {
  const clamped = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
