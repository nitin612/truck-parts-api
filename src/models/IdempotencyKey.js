const mongoose = require('mongoose');

/**
 * Stores idempotency keys for orders and webhooks so duplicate retries never double-charge,
 * double-decrement stock, or create duplicate orders. Documents expire automatically via TTL.
 */
const idempotencyKeySchema = new mongoose.Schema({
  scope: { type: String, required: true, default: 'order' },
  key: { type: String, required: true },
  requestHash: { type: String, default: '' },
  status: { type: String, enum: ['IN_PROGRESS', 'COMPLETED'], default: 'IN_PROGRESS' },
  statusCode: { type: Number, default: 201 },
  responseBody: { type: mongoose.Schema.Types.Mixed, default: null },
  expiresAt: { type: Date, required: true }
}, {
  timestamps: true
});

idempotencyKeySchema.index({ scope: 1, key: 1 }, { unique: true });
idempotencyKeySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('IdempotencyKey', idempotencyKeySchema);
