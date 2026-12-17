require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

/**
 * Re-sends the detailed new-order alert email for specific orders, e.g. ones whose alert went to
 * the old yopmail address. Sends to ADMIN_ORDER_EMAIL (falls back like the live API does), or to
 * the address given with --to.
 *
 * Dry run by default (shows the orders and the recipient); pass --send to email.
 *
 *   node scripts/resend-admin-order-email.cjs ATP-465846-705 ATP-831800-880
 *   node scripts/resend-admin-order-email.cjs ATP-465846-705 ATP-831800-880 --send
 *   node scripts/resend-admin-order-email.cjs ATP-465846-705 --to=aurextruckparts@gmail.com --send
 */

const args = process.argv.slice(2);
const send = args.includes('--send');
const toArg = (args.find((a) => a.startsWith('--to=')) || '').slice(5).trim();
const orderNumbers = args.filter((a) => !a.startsWith('--'));

(async () => {
  if (orderNumbers.length === 0) throw new Error('Give one or more order numbers, e.g. ATP-465846-705');
  if (toArg) process.env.ADMIN_ORDER_EMAIL = toArg;

  require('../src/models/User');
  const Order = require('../src/models/Order');
  const { sendAdminNewOrderEmail, adminOrderRecipients } = require('../src/services/notificationService');

  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Database: ${mongoose.connection.name} @ ${mongoose.connection.host}${send ? '' : '  (DRY RUN)'}`);
  console.log(`Recipient(s): ${adminOrderRecipients().join(', ') || '(none)'}`);

  for (const num of orderNumbers) {
    const order = await Order.findOne({ orderNumber: num }).populate('user', 'name email phone');
    if (!order) {
      console.log(`  ${num}: not found`);
      continue;
    }
    const paid = String(order.payment?.status || '').toUpperCase() === 'PAID';
    const label = `${num} | payment ${order.payment?.status || "?"} | $${Number(order.pricing?.grandTotal ?? 0).toFixed(2)} | ${order.shippingAddress?.fullName || order.guestEmail || ""}`;
    if (!send) {
      console.log(`  would send: ${label}`);
      continue;
    }
    const res = await sendAdminNewOrderEmail(order, paid ? { event: 'PAYMENT_RECEIVED' } : {});
    console.log(`  ${res?.success ? 'sent' : 'FAILED'}: ${label}${res?.error ? ` (${res.error})` : ''}${res?.simulated ? ' (SMTP not configured, nothing sent)' : ''}`);
  }

  if (!send) console.log('Dry run only. Re-run with --send to email.');
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err.message || err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
