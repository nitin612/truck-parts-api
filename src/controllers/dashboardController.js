const Order = require('../models/Order');
const Product = require('../models/Product');
const User = require('../models/User');
const Enquiry = require('../models/Enquiry');

const getDashboardStats = async (request, reply) => {
  const [
    totalOrders,
    totalProducts,
    pendingOrders,
    totalCustomers,
    tradeCustomers,
    openQuotes,
    lowStockProducts,
    revenueResult,
    recentOrders,
    recentQuotes
  ] = await Promise.all([
    Order.countDocuments(),
    Product.countDocuments(),
    Order.countDocuments({
      orderStatus: { $in: ['PENDING_PAYMENT', 'Pending payment', 'PROCESSING', 'PARTS_ALLOCATED'] }
    }),
    User.countDocuments(),
    User.countDocuments({ isTradeApproved: true }),
    Enquiry.countDocuments({
      status: { $in: ['NEW', 'New', 'IN_REVIEW'] }
    }),
    Product.countDocuments({
      status: 'PUBLISHED',
      $expr: { $lte: ['$inventory.stock', '$inventory.lowStockThreshold'] }
    }),
    // Revenue = money received (PAID) or invoiced on approved trade terms (AUTHORIZED); unpaid,
    // failed and cancelled orders are not revenue
    Order.aggregate([
      {
        $match: {
          'payment.status': { $in: ['PAID', 'AUTHORIZED'] },
          orderStatus: { $nin: ['Cancelled', 'Payment failed', 'Refunded'] }
        }
      },
      { $group: { _id: null, totalRevenue: { $sum: '$pricing.grandTotal' } } }
    ]),
    Order.find()
      .select('orderNumber orderStatus payment.status pricing.grandTotal shippingAddress.fullName shippingAddress.name shippingAddress.email guestEmail user createdAt')
      .populate('user', 'firstName lastName email companyName')
      .sort({ createdAt: -1 })
      .limit(10)
      .lean(),
    Enquiry.find()
      .select('enquiryNumber name customerName email topic status enquiryType createdAt')
      .sort({ createdAt: -1 })
      .limit(5)
      .lean()
  ]);

  const totalRevenue = revenueResult[0]?.totalRevenue || 0;

  const normalizedRecentOrders = recentOrders.map((o) => ({
    id: o.orderNumber || String(o._id),
    ref: o.orderNumber || String(o._id),
    address: {
      name: o.shippingAddress?.fullName || o.shippingAddress?.name || (o.user ? `${o.user.firstName || ''} ${o.user.lastName || ''}`.trim() : '')
    },
    email: o.shippingAddress?.email || o.guestEmail || o.user?.email || '',
    status: o.orderStatus || 'Packed in Campbellfield VIC',
    paymentStatus: o.payment?.status || '',
    total: o.pricing?.grandTotal || 0,
    placedAt: o.createdAt || new Date().toISOString()
  }));

  const stats = {
    revenue: Math.round(totalRevenue * 100) / 100,
    totalRevenue: Math.round(totalRevenue * 100) / 100,
    orders: totalOrders,
    totalOrders,
    products: totalProducts,
    totalProducts,
    customers: totalCustomers,
    totalCustomers,
    newEnquiries: openQuotes,
    openQuotes,
    pendingOrders,
    tradeCustomers,
    lowStockProducts
  };

  reply.send({
    success: true,
    stats,
    recentOrders: normalizedRecentOrders,
    data: {
      stats,
      recentOrders: normalizedRecentOrders,
      recentQuotes
    }
  });
};

module.exports = {
  getDashboardStats
};
