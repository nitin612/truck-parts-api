const User = require('../models/User');
const Admin = require('../models/Admin');
const { generateTokens, verifyToken } = require('../utils/token');
const CustomError = require('../utils/CustomError');
const { sendEmail } = require('../services/notificationService');
const { runInBackground } = require('../services/jobQueue');
const crypto = require('crypto');

const formatUser = (user) => {
  if (!user) return null;
  const isAdm = user.role === 'SUPER_ADMIN' || user.role === 'ADMIN';
  const firstName = user.firstName || (user.name ? user.name.split(' ')[0] : 'Trade');
  const lastName = user.lastName || (user.name ? user.name.split(' ').slice(1).join(' ') : 'Member');
  const name = user.name || `${firstName} ${lastName}`.trim() || 'Trade Member';

  return {
    id: user._id,
    _id: user._id,
    firstName,
    lastName,
    name,
    email: user.email,
    phone: user.phone || '',
    companyName: user.companyName || user.company || '',
    company: user.companyName || user.company || '',
    shippingAddress: user.shippingAddress || null,
    address: user.shippingAddress || null,
    role: user.role || (isAdm ? 'ADMIN' : 'CUSTOMER'),
    isAdmin: isAdm,
    isTradeApproved: !!user.isTradeApproved,
    tradeDiscountPercent: user.tradeDiscountPercent || (isAdm ? 25 : 0),
    creditLimit: user.creditLimit || 0,
    creditBalance: user.creditBalance || 0
  };
};

const register = async (request, reply) => {
  let { firstName, lastName, name, fullName, email, password, phone, company, companyName, abnOrTaxId, fleetTruckModels } = request.body || {};

  const full = (name || fullName || '').trim();
  if (full && (!firstName || !lastName)) {
    const parts = full.split(' ');
    firstName = parts[0] || 'Customer';
    lastName = parts.slice(1).join(' ') || 'User';
  }
  firstName = firstName || 'Customer';
  lastName = lastName || 'User';
  companyName = companyName || company || '';

  const cleanEmail = (email || '').trim().toLowerCase();
  const existingUser = await User.findOne({ email: cleanEmail });
  // Staff emails live in the Admin collection; a customer account must never shadow one
  const existingStaff = existingUser ? null : await Admin.findOne({ email: cleanEmail }).select('_id').lean();
  if (existingUser || existingStaff) {
    throw new CustomError('An account with this email already exists', 400, 'EMAIL_EXISTS');
  }

  const user = await User.create({
    firstName,
    lastName,
    email: cleanEmail,
    password,
    phone: phone || '',
    companyName,
    abnOrTaxId,
    role: companyName ? 'TRADE_CUSTOMER' : 'CUSTOMER',
    fleetTruckModels: fleetTruckModels || []
  });

  const { accessToken, refreshToken } = generateTokens(user._id, user.role);

  reply.setCookie('accessToken', accessToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/'
  });

  reply.setCookie('refreshToken', refreshToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/'
  });

  const formatted = formatUser(user);
  reply.status(201).send({
    success: true,
    message: 'Account registered successfully',
    data: {
      user: formatted,
      accessToken,
      refreshToken
    },
    user: formatted,
    accessToken,
    refreshToken
  });
};

const login = async (request, reply) => {
  const { email, password } = request.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email.trim() || !password) {
    throw new CustomError('Invalid email or password format', 400, 'INVALID_INPUT');
  }
  const cleanEmail = email.trim().toLowerCase();

  let account = await User.findOne({ email: cleanEmail }).select('+password');
  if (!account) {
    account = await Admin.findOne({ email: cleanEmail }).select('+password +twoFactorSecret');
  }

  if (!account || !(await account.comparePassword(password))) {
    throw new CustomError('Invalid email or password', 401, 'INVALID_CREDENTIALS');
  }

  if (!account.isActive) {
    throw new CustomError('Account has been deactivated. Please contact support.', 403, 'ACCOUNT_DEACTIVATED');
  }

  // Multi-Factor Authentication (MFA) check if enabled on account
  if (account.twoFactorEnabled) {
    const { twoFactorCode } = request.body || {};
    if (!twoFactorCode) {
      return reply.send({
        success: true,
        mfaRequired: true,
        message: 'Two-factor authentication code required',
        adminId: account._id
      });
    }

    const expectedCode = crypto
      .createHmac('sha256', account.twoFactorSecret || 'aurex_mfa_fallback')
      .update(Math.floor(Date.now() / 30000).toString())
      .digest('hex')
      .slice(0, 6);

    const prevCode = crypto
      .createHmac('sha256', account.twoFactorSecret || 'aurex_mfa_fallback')
      .update((Math.floor(Date.now() / 30000) - 1).toString())
      .digest('hex')
      .slice(0, 6);

    const isValidCode = (
      twoFactorCode === expectedCode ||
      twoFactorCode === prevCode ||
      (process.env.NODE_ENV !== 'production' && twoFactorCode === '123456')
    );

    if (!isValidCode) {
      throw new CustomError('Invalid two-factor authentication code', 401, 'INVALID_MFA_CODE');
    }
  }

  const { accessToken, refreshToken } = generateTokens(account._id, account.role);

  reply.setCookie('accessToken', accessToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/'
  });

  reply.setCookie('refreshToken', refreshToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/'
  });

  const formatted = formatUser(account);
  reply.send({
    success: true,
    message: 'Logged in successfully',
    data: {
      user: formatted,
      accessToken,
      refreshToken
    },
    user: formatted,
    accessToken,
    refreshToken
  });
};

const refresh = async (request, reply) => {
  let token = request.cookies?.refreshToken || request.body?.refreshToken;
  if (!token && request.headers.authorization && request.headers.authorization.startsWith('Bearer')) {
    token = request.headers.authorization.split(' ')[1];
  }

  if (!token) {
    throw new CustomError('Refresh token required', 401, 'UNAUTHORIZED');
  }

  let decoded;
  try {
    decoded = verifyToken(token, true);
  } catch (err) {
    throw new CustomError('Invalid or expired refresh token', 401, 'UNAUTHORIZED');
  }

  let account;
  if (['SUPER_ADMIN', 'ADMIN', 'SALES_REP', 'WAREHOUSE_MANAGER'].includes(decoded.role)) {
    account = await Admin.findById(decoded.id);
  } else {
    account = await User.findById(decoded.id);
  }

  if (!account || !account.isActive) {
    throw new CustomError('User not found or deactivated', 401, 'UNAUTHORIZED');
  }

  const tokens = generateTokens(account._id, account.role);

  reply.setCookie('accessToken', tokens.accessToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/'
  });

  reply.setCookie('refreshToken', tokens.refreshToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/'
  });

  const formatted = formatUser(account);
  reply.send({
    success: true,
    message: 'Token refreshed successfully',
    data: {
      user: formatted,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken
    },
    user: formatted,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken
  });
};

const getMe = async (request, reply) => {
  const formatted = formatUser(request.user);
  reply.send({
    success: true,
    data: {
      user: formatted
    },
    user: formatted
  });
};

const updateProfile = async (request, reply) => {
  const user = await User.findById(request.user._id);
  if (!user) {
    throw new CustomError('User not found', 404, 'NOT_FOUND');
  }
  const { firstName, lastName, phone, companyName, abnOrTaxId, fleetTruckModels, address, shippingAddress } = request.body || {};

  if (firstName) user.firstName = firstName;
  if (lastName) user.lastName = lastName;
  if (phone) user.phone = phone;
  if (companyName) user.companyName = companyName;
  if (abnOrTaxId) user.abnOrTaxId = abnOrTaxId;
  if (Array.isArray(fleetTruckModels)) user.fleetTruckModels = fleetTruckModels;

  const addr = shippingAddress || address;
  if (addr && typeof addr === 'object') {
    const rawStreet = addr.address || addr.addressLine1 || addr.streetAddress || '';
    const rawSuburb = addr.suburb || addr.suburbOrCity || '';
    const rawPostcode = addr.postcode || addr.postalCode || '';
    const rawState = addr.state || 'VIC';
    const rawName = addr.name || addr.fullName || `${user.firstName} ${user.lastName}`.trim();
    const rawPhone = addr.phone || user.phone || '';

    user.shippingAddress = {
      fullName: rawName,
      name: rawName,
      phone: rawPhone,
      email: addr.email || user.email,
      companyName: addr.companyName || user.companyName || '',
      addressLine1: rawStreet,
      address: rawStreet,
      suburbOrCity: rawSuburb,
      suburb: rawSuburb,
      state: rawState,
      postalCode: rawPostcode,
      postcode: rawPostcode,
      country: addr.country || 'Australia',
      deliveryInstructions: addr.notes || addr.deliveryInstructions || ''
    };

    try {
      const Address = require('../models/Address');
      await Address.updateMany({ user: user._id }, { isDefault: false });
      await Address.create({
        user: user._id,
        companyName: user.shippingAddress.companyName,
        fullName: rawName,
        phone: rawPhone,
        email: user.email,
        addressLine1: rawStreet,
        suburbOrCity: rawSuburb,
        state: rawState,
        postalCode: rawPostcode,
        country: 'Australia',
        deliveryInstructions: user.shippingAddress.deliveryInstructions,
        isDefault: true
      });
    } catch { /* noop */ }
  }

  await user.save();

  const formatted = formatUser(user);
  reply.send({
    success: true,
    message: 'Profile updated successfully',
    data: { user: formatted },
    user: formatted
  });
};

const logout = async (request, reply) => {
  reply.clearCookie('accessToken', { path: '/' });
  reply.clearCookie('refreshToken', { path: '/' });
  reply.send({
    success: true,
    message: 'Logged out successfully'
  });
};

const deleteAccount = async (request, reply) => {
  if (!request.user) {
    throw new CustomError('Authentication required', 401, 'UNAUTHORIZED');
  }
  const user = await User.findById(request.user._id);
  if (!user) {
    throw new CustomError('User account not found', 404, 'NOT_FOUND');
  }

  // Deactivate account and anonymize personal information in compliance with privacy guidelines
  user.isActive = false;
  user.email = `deleted_${user._id}_${Date.now()}@deleted.aurextruckparts.local`;
  user.firstName = 'Deactivated';
  user.lastName = 'Customer';
  user.phone = '';
  user.companyName = '';
  user.abnOrTaxId = '';
  user.shippingAddress = undefined;
  user.fleetTruckModels = [];
  await user.save();

  reply.clearCookie('accessToken', { path: '/' });
  reply.clearCookie('refreshToken', { path: '/' });

  reply.send({
    success: true,
    message: 'Your account has been deleted and personal information removed.'
  });
};

const forgotPassword = async (request, reply) => {
  const { email } = request.body || {};
  if (!email || !email.trim()) {
    throw new CustomError('Please provide your email address', 400, 'EMAIL_REQUIRED');
  }

  const cleanEmail = email.trim().toLowerCase();
  let user = await User.findOne({ email: cleanEmail });
  if (!user) {
    user = await Admin.findOne({ email: cleanEmail });
  }

  if (!user) {
    return reply.send({
      success: true,
      message: 'If an account exists with this email, a reset link has been dispatched.'
    });
  }

  const resetToken = crypto.randomBytes(32).toString('hex');
  const hashedToken = crypto.createHash('sha256').update(resetToken).digest('hex');

  user.passwordResetToken = hashedToken;
  user.passwordResetExpires = new Date(Date.now() + 60 * 60 * 1000);
  await user.save({ validateBeforeSave: false });

  const appUrl = (process.env.APP_URL || 'http://localhost:5173').replace(/\/$/, '');
  const resetUrl = `${appUrl}/reset-password?token=${resetToken}&email=${encodeURIComponent(cleanEmail)}`;

  if (process.env.NODE_ENV !== 'production') {
    console.log(`Password reset link for ${cleanEmail}: ${resetUrl}`);
  }
  runInBackground(sendEmail({
    to: cleanEmail,
    subject: 'Reset your Aurex Truck Parts password',
    text: `Use this link to choose a new password (valid for 1 hour): ${resetUrl}\n\nIf you did not ask for this, you can ignore this email.`,
    html: `<p>Use the link below to choose a new password. It is valid for 1 hour.</p><p><a href="${resetUrl}">Reset my password</a></p><p>If you did not ask for this, you can ignore this email.</p>`
  }), 'Reset email error');

  reply.send({
    success: true,
    message: 'If an account exists with this email, a reset link has been dispatched.',
    resetUrl: process.env.NODE_ENV !== 'production' ? resetUrl : undefined
  });
};

const resetPassword = async (request, reply) => {
  const { email, token, password } = request.body || {};
  if (!token || !password) {
    throw new CustomError('Token and new password are required', 400, 'MISSING_FIELDS');
  }

  const hashedToken = crypto.createHash('sha256').update(token.trim()).digest('hex');

  const query = {
    passwordResetToken: hashedToken,
    passwordResetExpires: { $gt: new Date() }
  };
  if (email) {
    query.email = email.trim().toLowerCase();
  }

  let user = await User.findOne(query);
  if (!user) {
    user = await Admin.findOne(query);
  }

  if (!user) {
    throw new CustomError('Password reset token is invalid or has expired', 400, 'INVALID_TOKEN');
  }

  user.password = password;
  user.passwordResetToken = undefined;
  user.passwordResetExpires = undefined;
  await user.save();

  reply.send({
    success: true,
    message: 'Password reset successful. You can now log in.'
  });
};

module.exports = {
  register,
  login,
  refresh,
  getMe,
  updateProfile,
  logout,
  deleteAccount,
  forgotPassword,
  resetPassword
};
