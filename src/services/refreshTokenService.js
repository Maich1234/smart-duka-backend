import crypto from 'crypto';
import DevicePushToken from '../models/DevicePushToken.js';
import RefreshToken from '../models/RefreshToken.js';

// 30-day sliding window: every rotation issues a fresh 30-day token, so an
// actively-used shop device stays signed in indefinitely while an abandoned
// one expires.
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const hashToken = (raw) => crypto.createHash('sha256').update(raw).digest('hex');

// Revocations recorded with one of these reasons were deliberate — a stale
// device retrying its refresh after one of these is an expected race, not an
// attack. Anything else (null, or 'rotated' from a normal same-device
// rotation) means the presented token was already consumed once before, i.e.
// a genuine replay.
const INTENTIONAL_REVOCATION_REASONS = new Set([
  'manual_logout',
  'superseded_by_new_device',
  'admin_force_logout',
  'password_change',
  'contact_change',
  'account_deleted',
  'staff_deactivated',
  'staff_removed',
]);

/** Issues a new refresh token for a user. Returns the RAW token (only time it exists in plaintext). */
export const issueRefreshToken = async (userId, device = {}, sessionId = crypto.randomUUID(), transaction = null) => {
  const raw = crypto.randomBytes(48).toString('hex');
  await RefreshToken.create([{
    user: userId,
    sessionId,
    tokenHash: hashToken(raw),
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    deviceId: device.deviceId ?? null,
    deviceName: device.deviceName ?? null,
    platform: device.platform ?? null,
  }], { session: transaction });
  return raw;
};

export class RefreshTokenError extends Error {
  constructor(message, code = 'SESSION_EXPIRED') {
    super(message);
    this.status = 401;
    this.code = code;
  }
}

/**
 * Validates + rotates a refresh token: the presented token is revoked and a
 * replacement is issued in the same MongoDB transaction.
 * Reuse of an already-revoked token usually means the token leaked — but it
 * can also mean a device was deliberately superseded (new login elsewhere,
 * admin force-logout, password change) and is now retrying its old refresh
 * token unaware it's dead. Only the former is treated as theft.
 */
export const rotateRefreshToken = async (raw) => {
  if (!raw || typeof raw !== 'string' || raw.length > 256) {
    throw new RefreshTokenError('Invalid refresh token');
  }
  const tokenHash = hashToken(raw);
  const now = new Date();

  let rotated;
  await RefreshToken.db.transaction(async (transaction) => {
    rotated = null;
    const doc = await RefreshToken.findOneAndUpdate(
      { tokenHash, revokedAt: null, expiresAt: { $gt: now } },
      { $set: { revokedAt: now, revokedReason: 'rotated' } },
      { session: transaction },
    );
    if (!doc) return null;
    const sessionId = doc.sessionId || crypto.randomUUID();
    if (!doc.sessionId) {
      await RefreshToken.updateOne({ _id: doc._id }, { $set: { sessionId } }, { session: transaction });
    }
    const refreshToken = await issueRefreshToken(doc.user, {
      deviceId: doc.deviceId,
      deviceName: doc.deviceName,
      platform: doc.platform,
    }, sessionId, transaction);
    rotated = { userId: doc.user, refreshToken, sessionId };
  });
  if (rotated) return rotated;

  const spent = await RefreshToken.findOne({ tokenHash });
  if (spent?.revokedAt && spent.expiresAt > now) {
    if (INTENTIONAL_REVOCATION_REASONS.has(spent.revokedReason)) {
      throw new RefreshTokenError('Session expired. Please sign in again.', 'SESSION_REVOKED_ELSEWHERE');
    }
    await revokeAllSessions(spent.user, 'token_reuse_detected');
  }
  throw new RefreshTokenError('Session expired. Please sign in again.');
};

/** Best-effort revocation on logout. Unknown tokens are ignored. */
export const revokeRefreshToken = async (raw, reason = 'manual_logout') => {
  if (!raw || typeof raw !== 'string') return;
  await RefreshToken.db.transaction(async (transaction) => {
    const doc = await RefreshToken.findOne({ tokenHash: hashToken(raw) }).session(transaction);
    if (!doc) return;
    const identity = doc.sessionId ? { sessionId: doc.sessionId } : { _id: doc._id };
    await RefreshToken.updateMany(
      { ...identity, $or: [{ revokedAt: null }, { revokedReason: 'rotated' }] },
      { $set: { revokedAt: new Date(), revokedReason: reason } },
      { session: transaction },
    );
    if (doc.sessionId) {
      await DevicePushToken.deleteMany({ user: doc.user, sessionId: doc.sessionId }, { session: transaction });
    }
  });
};

/**
 * Bulk-revokes every active session for a user (password change, admin
 * force-logout, or a staff login superseding every other device). Reason is
 * always set alongside revokedAt so a stale device's next rotate attempt can
 * tell this was intentional (see rotateRefreshToken).
 */
export const revokeAllSessions = async (userId, reason, session = null) => {
  const revoke = (transaction) => RefreshToken.updateMany(
    { user: userId, $or: [{ revokedAt: null }, { revokedReason: 'rotated' }] },
    { $set: { revokedAt: new Date(), revokedReason: reason } },
    { session: transaction },
  );
  if (session) return revoke(session);
  return RefreshToken.db.transaction(revoke);
};
