const User = require('../models/User');
const Order = require('../models/Order');
const CustomError = require('../utils/CustomError');
const escapeRegExp = require('../utils/escapeRegExp');

const canonicalOrderStatus = (raw) => {
  const s = String(raw || '').trim();
  if (!s) return 'Confirmed';
  if (s === 'Packed in Campbellfield VIC' || s === 'PROCESSING' || s === 'PARTS_ALLOCATED') return 'Confirmed';
  if (s === 'Courier booked' || s === 'In transit') return 'Dispatched';
  if (s === 'PENDING_PAYMENT') return 'Pending payment';
  return s;
};

const isExcludedSpendStatus = (status, paymentStatus) => {
  const s = String(status || '').toLowerCase();
  const p = String(paymentStatus || '').toUpperCase();
  return s.includes('cancel') || s.includes('fail') || s.includes('refund') || p === 'CANCELLED' || p === 'REFUNDED';
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const summarizeOrder = (o) => ({
  id: o.orderNumber || String(o._id),
  orderNumber: o.orderNumber || String(o._id),
  status: canonicalOrderStatus(o.orderStatus),
  rawStatus: o.orderStatus || 'Confirmed',
  paymentStatus: o.payment?.status || 'PENDING',
  paymentMethod: o.payment?.method || 'CARD',
  total: Number(o.pricing?.grandTotal) || 0,
  shippingFee: Number(o.pricing?.shippingFee) || 0,
  shippingMethod: o.shipping?.shippingMethod || '',
  carrier: o.shipping?.carrier || '',
  trackingNumber: o.shipping?.trackingNumber || '',
  itemCount: Array.isArray(o.items) ? o.items.reduce((sum, it) => sum + (Number(it.quantity) || 1), 0) : 0,
  items: (o.items || []).map((it) => ({
    sku: it.sku,
    name: it.name,
    qty: Number(it.quantity) || 1,
    unitPrice: Number(it.unitPrice) || 0,
    total: Number(it.total) || 0
  })),
  shippingAddress: o.shippingAddress || null,
  createdAt: o.createdAt || new Date().toISOString()
});

const pickPhone = (user, orders) => {
  if (user?.phone) return user.phone;
  if (user?.shippingAddress?.phone) return user.shippingAddress.phone;
  for (const o of orders) {
    if (o.shippingAddress?.phone) return o.shippingAddress.phone;
  }
  return '';
};

const pickAddress = (user, orders) => {
  for (const o of orders) {
    if (o.shippingAddress && (o.shippingAddress.addressLine1 || o.shippingAddress.suburbOrCity || o.shippingAddress.postalCode)) {
      return o.shippingAddress;
    }
  }
  return user?.shippingAddress || null;
};

const adminGetCustomers = async (request, reply) => {
  const { role, isTradeApproved, type, orderStatus, search, page = 1, limit = 500 } = request.query || {};

  const userFilter = {};
  if (role) userFilter.role = role;
  if (isTradeApproved !== undefined) userFilter.isTradeApproved = isTradeApproved === 'true';

  const [users, allOrders] = await Promise.all([
    User.find(userFilter)
      .select('firstName lastName email phone companyName abnOrTaxId role isTradeApproved tradeDiscountPercent isActive shippingAddress createdAt')
      .sort({ createdAt: -1 })
      .lean(),
    Order.find({})
      .select('orderNumber user isGuest guestEmail shippingAddress pricing.grandTotal pricing.shippingFee payment.status payment.method shipping.shippingMethod shipping.carrier shipping.trackingNumber orderStatus items createdAt')
      .sort({ createdAt: -1 })
      .lean()
  ]);

  const userById = new Map(users.map((u) => [String(u._id), u]));
  const userByEmail = new Map(
    users
      .filter((u) => u.email)
      .map((u) => [String(u.email).trim().toLowerCase(), u])
  );

  const ordersByUserId = new Map();
  const guestGroups = new Map();

  for (const o of allOrders) {
    const uid = o.user ? String(o.user) : '';
    const email = String(o.guestEmail || o.shippingAddress?.email || '').trim().toLowerCase();

    let matchedUser = uid && userById.has(uid) ? userById.get(uid) : null;
    if (!matchedUser && email && userByEmail.has(email)) {
      matchedUser = userByEmail.get(email);
    }

    if (matchedUser) {
      const key = String(matchedUser._id);
      if (!ordersByUserId.has(key)) ordersByUserId.set(key, []);
      ordersByUserId.get(key).push(o);
    } else if (!role && isTradeApproved === undefined) {
      const guestKey = email || `order:${o.orderNumber || o._id}`;
      if (!guestGroups.has(guestKey)) {
        guestGroups.set(guestKey, { email, orders: [] });
      }
      guestGroups.get(guestKey).orders.push(o);
    }
  }

  const buildCustomerRecord = ({ user = null, guestEmail = '', orders = [] }) => {
    const summaries = orders.map(summarizeOrder);
    let totalSpent = 0;
    let paidSpent = 0;
    const statusSet = new Set();

    for (const s of summaries) {
      statusSet.add(s.status);
      if (!isExcludedSpendStatus(s.status, s.paymentStatus)) {
        totalSpent += s.total;
        if (['PAID', 'AUTHORIZED'].includes(String(s.paymentStatus || '').toUpperCase())) {
          paidSpent += s.total;
        }
      }
    }

    const latestOrder = summaries[0] || null;
    const latestRawOrder = orders[0] || null;
    const isGuest = !user;
    const resolvedEmail = user?.email || guestEmail || latestRawOrder?.shippingAddress?.email || '';
    const resolvedName = user
      ? `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.companyName || resolvedEmail
      : latestRawOrder?.shippingAddress?.fullName ||
        latestRawOrder?.shippingAddress?.name ||
        latestRawOrder?.shippingAddress?.companyName ||
        resolvedEmail ||
        'Guest Customer';
    const resolvedCompany =
      user?.companyName ||
      orders.find((o) => o.shippingAddress?.companyName)?.shippingAddress?.companyName ||
      '';

    return {
      id: user ? String(user._id) : `guest:${guestEmail || latestOrder?.orderNumber || 'unknown'}`,
      _id: user ? user._id : undefined,
      isGuest,
      accountType: isGuest ? 'Guest' : 'Registered',
      name: resolvedName,
      email: resolvedEmail,
      phone: pickPhone(user, orders),
      company: resolvedCompany,
      companyName: resolvedCompany,
      abnOrTaxId: user?.abnOrTaxId || '',
      role: user?.role || 'GUEST',
      isTradeApproved: !!user?.isTradeApproved,
      tradeDiscountPercent: Number(user?.tradeDiscountPercent) || 0,
      isActive: user ? user.isActive !== false : true,
      latestAddress: pickAddress(user, orders),
      orderCount: summaries.length,
      totalSpent: round2(totalSpent),
      paidSpent: round2(paidSpent),
      orderStatuses: Array.from(statusSet),
      latestOrderStatus: latestOrder?.status || null,
      latestOrderAt: latestOrder?.createdAt || null,
      orders: summaries,
      createdAt: user?.createdAt || orders[orders.length - 1]?.createdAt || new Date().toISOString()
    };
  };

  let combined = [
    ...users.map((u) =>
      buildCustomerRecord({ user: u, orders: ordersByUserId.get(String(u._id)) || [] })
    ),
    ...Array.from(guestGroups.entries()).map(([, g]) =>
      buildCustomerRecord({ user: null, guestEmail: g.email, orders: g.orders })
    )
  ];

  // Sort by most recent order activity (or registration date) so active buyers appear first
  combined.sort((a, b) => {
    const tA = new Date(a.latestOrderAt || a.createdAt || 0).getTime();
    const tB = new Date(b.latestOrderAt || b.createdAt || 0).getTime();
    return tB - tA;
  });

  if (type === 'guest') combined = combined.filter((c) => c.isGuest);
  else if (type === 'registered') combined = combined.filter((c) => !c.isGuest);

  if (orderStatus) {
    if (orderStatus === 'NONE') {
      combined = combined.filter((c) => c.orderCount === 0);
    } else {
      combined = combined.filter((c) => c.orderStatuses.includes(orderStatus));
    }
  }

  if (search) {
    const q = String(search).trim().toLowerCase();
    combined = combined.filter((c) => {
      const orderNums = c.orders.map((o) => o.orderNumber).join(' ');
      return `${c.name} ${c.email} ${c.phone} ${c.company} ${orderNums}`.toLowerCase().includes(q);
    });
  }

  const total = combined.length;
  const parsedLimit = Math.max(1, Number(limit) || 500);
  const parsedPage = Math.max(1, Number(page) || 1);
  const skip = (parsedPage - 1) * parsedLimit;
  const items = combined.slice(skip, skip + parsedLimit);

  reply.send({
    success: true,
    count: items.length,
    items,
    data: {
      customers: items,
      items,
      pagination: {
        total,
        page: parsedPage,
        pages: Math.ceil(total / parsedLimit),
        limit: parsedLimit
      }
    }
  });
};

const adminGetCustomerDetail = async (request, reply) => {
  const idParam = String(request.params.id || '');
  if (idParam.startsWith('guest:')) {
    const key = idParam.slice(6).trim().toLowerCase();
    const query = key.includes('@')
      ? { $or: [{ guestEmail: key }, { 'shippingAddress.email': new RegExp(`^${escapeRegExp(key)}$`, 'i') }] }
      : { orderNumber: key.toUpperCase() };
    const orders = await Order.find(query).sort({ createdAt: -1 }).lean();
    if (!orders.length) throw new CustomError('Guest customer not found', 404, 'CUSTOMER_NOT_FOUND');
    const latest = orders[0];
    return reply.send({
      success: true,
      data: {
        customer: {
          id: idParam,
          isGuest: true,
          name: latest.shippingAddress?.fullName || latest.shippingAddress?.name || latest.guestEmail || 'Guest Customer',
          email: latest.guestEmail || latest.shippingAddress?.email || '',
          phone: latest.shippingAddress?.phone || '',
          companyName: latest.shippingAddress?.companyName || '',
          shippingAddress: latest.shippingAddress || null
        },
        orders: orders.map(summarizeOrder)
      }
    });
  }

  const customer = await User.findById(idParam).lean();
  if (!customer) throw new CustomError('Customer not found', 404, 'CUSTOMER_NOT_FOUND');

  const orders = await Order.find({
    $or: [
      { user: customer._id },
      ...(customer.email ? [{ guestEmail: String(customer.email).toLowerCase() }] : [])
    ]
  })
    .sort({ createdAt: -1 })
    .lean();

  reply.send({
    success: true,
    data: { customer, orders: orders.map(summarizeOrder) }
  });
};

const adminUpdateTradeStatus = async (request, reply) => {
  const customer = await User.findById(request.params.id);
  if (!customer) throw new CustomError('Customer not found', 404, 'CUSTOMER_NOT_FOUND');

  const { isTradeApproved, tradeDiscountPercent, creditLimit, role } = request.body;

  if (isTradeApproved !== undefined) customer.isTradeApproved = isTradeApproved;
  if (tradeDiscountPercent !== undefined) customer.tradeDiscountPercent = Number(tradeDiscountPercent);
  if (creditLimit !== undefined) customer.creditLimit = Number(creditLimit);
  if (role) customer.role = role;

  await customer.save();

  reply.send({
    success: true,
    message: 'Trade account status updated successfully',
    data: { customer }
  });
};

const adminToggleCustomerActive = async (request, reply) => {
  const customer = await User.findById(request.params.id);
  if (!customer) throw new CustomError('Customer not found', 404, 'CUSTOMER_NOT_FOUND');

  customer.isActive = !customer.isActive;
  await customer.save();

  reply.send({
    success: true,
    message: `Customer account ${customer.isActive ? 'activated' : 'deactivated'}`,
    data: { customer }
  });
};

const adminDeleteCustomer = async (request, reply) => {
  const { id } = request.params;
  const isObjectId = /^[0-9a-fA-F]{24}$/.test(id);
  const customer = isObjectId ? await User.findById(id) : await User.findOne({ email: id });
  if (!customer) throw new CustomError('Customer not found', 404, 'CUSTOMER_NOT_FOUND');

  await customer.deleteOne();

  reply.send({
    success: true,
    message: 'Customer account deleted successfully'
  });
};

module.exports = {
  adminGetCustomers,
  adminGetCustomerDetail,
  adminUpdateTradeStatus,
  adminToggleCustomerActive,
  adminDeleteCustomer
};
