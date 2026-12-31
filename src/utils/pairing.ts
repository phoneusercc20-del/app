const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_LENGTH = 6;
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;

export function normalizePairingCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, PAIRING_CODE_LENGTH);
}

export function isValidPairingCode(raw: string): boolean {
  const normalized = normalizePairingCode(raw);
  if (normalized.length !== PAIRING_CODE_LENGTH) return false;
  for (const ch of normalized) {
    if (!PAIRING_ALPHABET.includes(ch)) return false;
  }
  return true;
}

export function formatPairingCode(raw: string): string {
  const clean = normalizePairingCode(raw);
  if (clean.length <= 3) return clean;
  return `${clean.slice(0, 3)}-${clean.slice(3)}`;
}

export function getPairingCodeExpiryRemainingSec(expiresAtMs: number | null, nowMs = Date.now()): number {
  if (!expiresAtMs) return 0;
  return Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000));
}

export function formatCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
