import User from '../models/User.js';
import Subscription from '../models/Subscription.js';
import PlatformConfig from '../models/PlatformConfig.js';
import RefreshToken from '../models/RefreshToken.js';
import { DEFAULT_STAFF_PERMISSIONS, withImpliedPermissions } from '../constants/permissions.js';
import { parsePagination } from '../utils/pagination.js';
import { escapeRegex } from '../utils/escapeRegex.js';
import { getBillableUserCount } from '../services/subscriptionPricingService.js';
import { computeSeatChange } from '../services/seatBillingService.js';
import { mutateStaffWithBilling } from '../services/staffBillingMutation.js';
import { resolveStaffEmailSlot } from './seatPaymentController.js';
import { revokeAllSessions } from '../services/refreshTokenService.js';
import { logAudit } from '../services/auditLogService.js';
import { sendPushToUser } from '../utils/push.js';
import { notifySecurityEvent } from '../utils/securityAlerts.js';
import { isSystemGeneratedEmail } from '../utils/staffEmailSlug.js';
import { sendVerificationEmail } from '../utils/emailVerification.js';
import { notifyShopEvent } from '../services/notificationSettingsService.js';

/** Order-independent equality for the permissions string arrays, so resending the same set isn't flagged as a change. */
const sameStringSet = (a = [], b = []) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** Bump the effective-access version for any change that affects staff capabilities. */
const bumpAccessVersion = (staff) => {
  staff.accessVersion = (Number.isFinite(staff.accessVersion) ? staff.accessVersion : 0) + 1;
};

/**
 * Login guarantees at most one unrevoked+unexpired RefreshToken per staff
 * user, so this is a flat lookup with no "latest per user" grouping needed.
 */
const attachActiveSessions = async (staffList) => {
  const ids = staffList.map((s) => s._id);
  const sessions = await RefreshToken.find({ user: { $in: ids }, revokedAt: null, expiresAt: { $gt: new Date() } });
  const byUser = new Map(sessions.map((s) => [String(s.user), s]));
  return staffList.map((staff) => {
    const session = byUser.get(String(staff._id));
    const obj = staff.toObject ? staff.toObject() : staff;
    obj.activeSession = session
      ? { deviceName: session.deviceName, platform: session.platform, lastActiveAt: session.createdAt }
      : null;
    return obj;
  });
};

export const getStaff = async (req, res) => {
  const { search, startDate, endDate } = req.query;
  const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 10 });
  const query = { role: 'staff', shop: req.user.shop._id };
  if (search) {
    query.$or = [
      { name: { $regex: escapeRegex(search), $options: 'i' } },
      { email: { $regex: escapeRegex(search), $options: 'i' } },
    ];
  }
  if (startDate || endDate) {
    query.createdAt = {};
    if (startDate) query.createdAt.$gte = new Date(startDate);
    if (endDate) query.createdAt.$lte = new Date(endDate);
  }
  const teamScope = { role: 'staff', shop: req.user.shop._id };
  const [staff, total, teamTotal, inactiveTotal] = await Promise.all([
    User.find(query).select('-password').sort({ createdAt: -1 }).skip(skip).limit(limit),
    User.countDocuments(query),
    User.countDocuments(teamScope),
    User.countDocuments({ ...teamScope, isActive: false }),
  ]);
  res.json({
    success: true,
    data: await attachActiveSessions(staff),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    // Whole-team counts, independent of the current search/pagination, so
    // list headers don't report "10 team members" on a 30-person shop.
    summary: {
      total: teamTotal,
      inactive: inactiveTotal,
      active: Math.max(0, teamTotal - inactiveTotal),
    },
  });
};

export const getStaffById = async (req, res) => {
  const staff = await User.findOne({ _id: req.params.id, role: 'staff', shop: req.user.shop._id }).select('-password');
  if (!staff) return res.status(404).json({ success: false, message: 'Staff not found' });
  const [withSession] = await attachActiveSessions([staff]);
  res.json({ success: true, data: withSession });
};

export const createStaff = async (req, res) => {
  const { email } = req.body;
  try {
    await resolveStaffEmailSlot(email);
  } catch (err) {
    return res.status(err.status ?? 500).json({ success: false, code: err.code, message: err.message });
  }

  const shopId = req.user.shop._id;
  const isEmailVerified = isSystemGeneratedEmail(email, req.user.shop.name);
  const { staff, subscription, adjustment } = await mutateStaffWithBilling({
    shopId, reason: 'staff_added',
    mutate: async session => {
      const staff = new User({
        ...req.body, role: 'staff', shop: shopId, isActive: true, isEmailVerified,
        permissions: withImpliedPermissions(req.body.permissions ?? DEFAULT_STAFF_PERMISSIONS),
      });
      await staff.save({ session });
      return { staff };
    },
  });

  // Awaited: a serverless invocation is frozen once the response is flushed, so
  // a dangling promise here never even reached the code generation — real-email
  // staff were left unverified, with no code, and therefore unable to log in.
  // The staff record is already saved, so a mail failure is reported, not fatal.
  let emailSent = true;
  if (!isEmailVerified) {
    try {
      await sendVerificationEmail(staff);
    } catch (err) {
      emailSent = false;
      console.error('[createStaff] verification email failed for', staff.email, '-', err.message);
    }
  }

  // Nudge, not a gate — staff creation above already happened unconditionally.
  // Web can act on this (prompt to pay the seat top-up right away); mobile
  // has no payment UI to act on it with at all, so it's simply ignored there
  // and the charge rides to the next invoice exactly as it does today.
  const platform = await PlatformConfig.get();
  const immediateChargeRecommended = Boolean(platform.immediateSeatBilling) && (adjustment?.proratedAmount ?? 0) > 0;

  await notifyShopEvent({
    shopId,
    eventKey: 'staff_access_changed',
    title: 'Staff member added',
    body: `${staff.name} was added to your team.`,
    data: { type: 'staff_access_changed', staffId: String(staff._id) },
    dedupeKey: `staff-access:added:${staff._id}`,
    excludeUserId: req.user._id,
  }).catch(() => {});

  const staffResponse = staff.toObject();
  delete staffResponse.password;
  res.status(201).json({
    success: true,
    data: staffResponse,
    emailSent,
    billing: adjustment
      ? {
        addedToNextInvoice: adjustment.proratedAmount,
        currency: subscription.plan.currency,
        nextInvoiceAt: subscription.currentPeriodEnd,
        immediateChargeRecommended,
      }
      : null,
  });
};

/**
 * GET /staff/seat-preview — what adding one more team member will add to the
 * next invoice. Purely informational: the client shows it as a note before
 * the owner commits, and has no way to pay it. Replaces the old
 * SEAT_PAYMENT_REQUIRED 409 + STK push, which charged a full billing period
 * up front regardless of how much of it was left.
 */
export const previewSeatAddition = async (req, res) => {
  const shopId = req.user.shop._id;
  const subscription = await Subscription.findOne({ shop: shopId }).populate('plan').lean();
  if (!subscription?.plan) {
    return res.json({ success: true, data: { willCharge: false, amount: 0 } });
  }

  const currentCount = await getBillableUserCount(shopId);
  const change = computeSeatChange({
    plan: subscription.plan,
    subscription,
    fromCount: currentCount,
    toCount: currentCount + 1,
  });

  res.json({
    success: true,
    data: {
      willCharge: change.proratedAmount > 0,
      amount: change.proratedAmount,
      fullPeriodAmount: change.fullAmount,
      currency: subscription.plan.currency,
      nextInvoiceAt: subscription.currentPeriodEnd,
      billingCycle: subscription.billingCycle,
    },
  });
};

export const checkStaffEmailAvailability = async (req, res) => {
  const email = String(req.query.email || '').toLowerCase().trim();
  if (!email) return res.status(400).json({ success: false, message: 'email is required' });

  const exists = await User.exists({ email });
  res.json({ success: true, data: { available: !exists } });
};

export const updateStaff = async (req, res) => {
  const shopId = req.user.shop._id;
  const { name, email, phone, isActive, permissions, commissionEligible, expectedAccessVersion } = req.body;
  const nextEmail = typeof email === 'string' ? email.trim().toLowerCase() : undefined;
  let deactivated = false;
  const { staff, changes, previousEmail, adjustment } = await mutateStaffWithBilling({
    shopId,
    mutate: async session => {
      const staff = await User.findOne({ _id: req.params.id, role: 'staff', shop: shopId }).session(session);
      if (!staff) throw Object.assign(new Error('Staff not found'), { status: 404 });
      const currentAccessVersion = Number.isFinite(staff.accessVersion) ? staff.accessVersion : 0;
      if (expectedAccessVersion !== undefined && currentAccessVersion !== expectedAccessVersion) {
        throw Object.assign(
          new Error('This staff member was updated by someone else. Reload the latest permissions and try again.'),
          { status: 409, publicCode: 'STAFF_ACCESS_CONFLICT' },
        );
      }
      const previousEmail = staff.email;
      const nextPermissions = permissions ? withImpliedPermissions(permissions) : null;
      const changes = [];
      let accessChanged = false;
      if (name && name !== staff.name) {
        changes.push('name changed');
        staff.name = name;
      }
      const emailChanged = !!nextEmail && nextEmail !== staff.email;
      if (emailChanged) {
        // Email is globally unique across accounts (owner, staff, other shops).
        // Check before mutating so the owner gets a clear 409 instead of a raw
        // duplicate-key failure after the billing transaction retries.
        const emailOwner = await User.findOne({ email: nextEmail, _id: { $ne: staff._id } }).select('_id').session(session);
        if (emailOwner) {
          throw Object.assign(
            new Error('An account with this email address already exists.'),
            { status: 409, publicCode: 'STAFF_EMAIL_IN_USE' },
          );
        }
        changes.push(`email changed to ${nextEmail}`);
        staff.email = nextEmail;
      }
      if (phone && phone !== staff.phone) { changes.push(`phone number changed to ${phone}`); staff.phone = phone; }
      if (isActive !== undefined && isActive !== staff.isActive) {
        changes.push(isActive ? 'account reactivated' : 'account deactivated');
        staff.isActive = isActive;
        accessChanged = true;
        if (isActive === false) deactivated = true;
      }
      if (nextPermissions && !sameStringSet(nextPermissions, staff.permissions)) {
        changes.push('permissions updated');
        staff.permissions = nextPermissions;
        accessChanged = true;
      }
      if (commissionEligible !== undefined && commissionEligible !== staff.commissionEligible) {
        changes.push(commissionEligible ? 'commission eligibility enabled' : 'commission eligibility disabled');
        staff.commissionEligible = commissionEligible;
        accessChanged = true;
      }
      if (accessChanged) bumpAccessVersion(staff);
      await staff.save({ session });
      if (deactivated) {
        // Revoke in the same transaction as the deactivation: an immediately
        // deactivated staff member must not keep using or refresh a session.
        await revokeAllSessions(staff._id, 'staff_deactivated', session);
      }
      return { staff, changes, previousEmail, billingReason: isActive ? 'staff_reactivated' : 'staff_deactivated' };
    },
  });

  if (changes.length > 0) {
    await logAudit({
      shopId,
      userId: req.user._id,
      action: 'auth.staff_update',
      entityType: 'User',
      entityId: staff._id,
      details: { changes, performedBy: req.user._id, staffId: staff._id },
      req,
    });
    // Alert the pre-change email — if this account is ever taken over, the
    // real staff member is still warned even when the change comes from
    // their own owner's account.
    await notifySecurityEvent(staff, 'staff_account_updated', { req, detail: changes.join(', '), email: previousEmail || staff.email });
  }

  if (changes.length > 0) {
    await notifyShopEvent({
      shopId,
      eventKey: 'staff_access_changed',
      title: staff.isActive === false ? 'Staff account deactivated' : 'Staff account updated',
      body: `${staff.name}: ${changes.join('; ')}`,
      data: { type: 'staff_access_changed', staffId: String(staff._id) },
      excludeUserId: req.user._id,
    }).catch(() => {});
  }

  const staffResponse = staff.toObject();
  delete staffResponse.password;
  res.json({
    success: true,
    data: staffResponse,
    billing: adjustment ? { addedToNextInvoice: adjustment.proratedAmount } : null,
  });
};

export const deleteStaff = async (req, res) => {
  const shopId = req.user.shop._id;
  const { staff } = await mutateStaffWithBilling({
    shopId, reason: 'staff_removed',
    mutate: async session => {
      const staff = await User.findOne({ _id: req.params.id, role: 'staff', shop: shopId }).session(session);
      if (!staff) throw Object.assign(new Error('Staff not found'), { status: 404 });
      await staff.deleteOne({ session });
      await revokeAllSessions(staff._id, 'staff_removed', session);
      return { staff };
    },
  });

  await notifyShopEvent({
    shopId,
    eventKey: 'staff_access_changed',
    title: 'Staff member removed',
    body: `${staff?.name ?? 'A staff member'} was removed from your team.`,
    data: { type: 'staff_access_changed', staffId: String(req.params.id) },
    excludeUserId: req.user._id,
  }).catch(() => {});

  res.json({ success: true, message: 'Staff deleted successfully' });
};

export const resetStaffPassword = async (req, res) => {
  const { newPassword } = req.body;
  const staff = await User.findOne({ _id: req.params.id, role: 'staff', shop: req.user.shop._id });
  if (!staff) return res.status(404).json({ success: false, message: 'Staff not found' });

  staff.password = newPassword;
  await staff.save();

  await revokeAllSessions(staff._id, 'password_change');
  await logAudit({
    shopId: req.user.shop._id,
    userId: staff._id,
    action: 'auth.password_change',
    entityType: 'RefreshToken',
    details: { performedBy: req.user._id },
    req,
  });
  await notifySecurityEvent(staff, 'password_change', { req, detail: 'This was done by your shop owner.' });

  res.json({ success: true, message: 'Password reset successfully' });
};

export const forceLogoutStaff = async (req, res) => {
  const staff = await User.findOne({ _id: req.params.id, role: 'staff', shop: req.user.shop._id });
  if (!staff) return res.status(404).json({ success: false, message: 'Staff not found' });

  const activeSession = await RefreshToken.findOne({ user: staff._id, revokedAt: null, expiresAt: { $gt: new Date() } });
  await revokeAllSessions(staff._id, 'admin_force_logout');
  await logAudit({
    shopId: req.user.shop._id,
    userId: staff._id,
    action: 'auth.force_logout',
    entityType: 'RefreshToken',
    details: { performedBy: req.user._id },
    req,
  });

  if (activeSession) {
    await sendPushToUser(staff, {
      title: 'Signed out',
      body: 'You were signed out by your shop owner.',
      data: { type: 'force_logout', deviceId: activeSession.deviceId },
    }).catch((err) => console.error('[forceLogoutStaff] push failed', err.message));
    // Push already sent above with the force-logout data type the client
    // acts on — this only adds the email leg of the alert.
    await notifySecurityEvent(staff, 'force_logout', { req, skipPush: true });
  }

  res.json({ success: true, message: 'Staff member signed out' });
};

export const getStaffSales = async (req, res) => {
  const Sale = (await import('../models/Sale.js')).default;
  const staff = await User.findOne({ _id: req.params.id, role: 'staff', shop: req.user.shop._id });
  if (!staff) return res.status(404).json({ success: false, message: 'Staff not found' });

  const { startDate, endDate } = req.query;
  const { page, limit, skip } = parsePagination(req.query);
  const query = { staff: staff._id, shop: req.user.shop._id };
  if (startDate || endDate) {
    query.createdAt = {};
    if (startDate) query.createdAt.$gte = new Date(startDate);
    if (endDate) query.createdAt.$lte = new Date(endDate);
  }

  const [sales, total] = await Promise.all([
    Sale.find(query).skip(skip).limit(limit).sort({ createdAt: -1 }),
    Sale.countDocuments(query),
  ]);

  res.json({
    success: true,
    data: sales,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
};

export const getStaffCommission = async (req, res) => {
  const staff = await User.findOne({ _id: req.params.id, role: 'staff', shop: req.user.shop._id });
  if (!staff) return res.status(404).json({ success: false, message: 'Staff not found' });

  const { getCommissionSummary } = await import('../services/commissionService.js');
  const { startDate, endDate } = req.query;
  const summary = await getCommissionSummary(req.user.shop._id, staff._id, { startDate, endDate });
  res.json({ success: true, data: { ...summary, eligible: staff.commissionEligible === true } });
};

export const updateStaffPermissions = async (req, res) => {
  const { permissions } = req.body;
  const staff = await User.findOne({ _id: req.params.id, role: 'staff', shop: req.user.shop._id });
  if (!staff) return res.status(404).json({ success: false, message: 'Staff not found' });

  const nextPermissions = withImpliedPermissions(permissions);
  const changed = !sameStringSet(nextPermissions, staff.permissions);
  if (changed) {
    staff.permissions = nextPermissions;
    bumpAccessVersion(staff);
    await staff.save();

    await logAudit({
      shopId: req.user.shop._id,
      userId: staff._id,
      action: 'auth.permissions_update',
      entityType: 'User',
      entityId: staff._id,
      details: { performedBy: req.user._id },
      req,
    });
    await notifySecurityEvent(staff, 'permissions_updated', { req });
  }

  res.json({
    success: true,
    data: staff.permissions,
    accessVersion: staff.accessVersion,
    changed,
  });
};