/**
 * Returns a plain object containing only allowlisted top-level keys from `input`,
 * preventing mass-assignment of internal counters, ownership fields, or Mongoose operators.
 */
function pickFields(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
      out[key] = input[key];
    }
  }
  return out;
}

module.exports = { pickFields };
