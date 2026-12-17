require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');

/**
 * Re-sends the customer's order email for specific orders whose emails never went out (before the
 * Dec 2026 fix, Vercel cut emails off after responding). Sends the one email that matches the order's
 * current state, so the customer gets a single up-to-date message:
 *   Delivered -> "Order Delivered", Dispatched -> "Order Dispatched", Packed -> "Order Packed",
 *   paid -> "Order Confirmed", otherwise -> "Order Received".
 *
 * Uses the SMTP settings in this machine's .env (SMTP_USER / SMTP_PASSWORD / SMTP_FROM), so set those to
 * the same sending account as Vercel before running.
 *
 * Dry run by default (shows each order, the customer and which email); pass --send to email.
 *
 *   node scripts/resend-customer-order-email.cjs ATP-465846-705 ATP-831800-880
 *   node scripts/resend-customer-order-email.cjs ATP-465846-705 ATP-831800-880 --send
 */

const args = process.argv.slice(2);
const send = args.includes('--send');
const orderNumbers = args.filter((a) => !a.startsWith('--'));

(async () => {
  if (orderNumbers.length === 0) throw new Error('Give one or more order numbers, e.g. ATP-465846-705');

  require('../src/models/User');
  const Order = require('../src/models/Order');
  const n = require('../src/services/notificationService');

  const pick = (order) => {
    const st = String(order.orderStatus || '').toLowerCase();
    if (st.includes('deliver')) return ['Order Delivered', () => n.sendOrderDeliveredEmail(order)];
    if (st.includes('dispatch') || st.includes('transit') || st.includes('courier')) {
      return ['Order Dispatched', () => n.sendOrderDispatchedEmail(order, {
        trackingNumber: order.shipping?.trackingNumber,
        carrier: order.shipping?.carrier,
        consignmentId: order.shipping?.consignmentId,
      })];
    }
    if (st.includes('pack')) return ['Order Packed', () => n.sendOrderPackedEmail(order)];
    if (String(order.payment?.status || '').toUpperCase() === 'PAID') return ['Order Confirmed', () => n.sendOrderConfirmedEmail(order)];
    return ['Order Received', () => n.sendOrderPlacedEmail(order)];
  };

  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Database: ${mongoose.connection.name} @ ${mongoose.connection.host}${send ? '' : '  (DRY RUN)'}`);
  console.log(`Sending account: ${process.env.SMTP_FROM || process.env.SMTP_USER || '(SMTP not configured)'}`);

  for (const num of orderNumbers) {
    const order = await Order.findOne({ orderNumber: num }).populate('user', 'name email phone');
    if (!order) {
      console.log(`  ${num}: not found`);
      continue;
    }
    const to = order.guestEmail || order.shippingAddress?.email || order.user?.email || '(no email)';
    const [label, run] = pick(order);
    const line = `${num} | ${order.shippingAddress?.fullName || ''} <${to}> | ${order.orderStatus} / payment ${order.payment?.status} | email: ${label}`;
    if (!send) {
      console.log(`  would send: ${line}`);
      continue;
    }
    const res = await run();
    console.log(`  ${res?.success && !res?.simulated ? 'sent' : 'NOT SENT'}: ${line}${res?.error ? ` (${res.error})` : ''}${res?.simulated ? ' (SMTP not configured)' : ''}`);
  }

  if (!send) console.log('Dry run only. Re-run with --send to email.');
  await mongoose.disconnect();
})().catch(async (err) => {
  console.error(err.message || err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
