/**
 * validate.js — Input validation helpers for Express routes.
 * Prevents excessively long strings, missing fields, and type mismatches.
 */

const MAX_USERNAME = 50;
const MAX_PASSWORD = 128;
const MAX_NAME = 100;
const MAX_EMAIL = 254;
const MAX_PHONE = 20;
const MAX_REASON = 500;
const MAX_MESSAGE = 5000;
const MAX_TEXT = 1000;
const MAX_URL = 2048;

/**
 * Validate required fields exist and are non-empty strings.
 * @param {Object} body - request body
 * @param {string[]} fields - required field names
 * @returns {string|null} error message or null
 */
function requireFields(body, fields) {
  for (const field of fields) {
    if (body[field] === undefined || body[field] === null || body[field] === '') {
      return `${field} is required`;
    }
  }
  return null;
}

/**
 * Validate a string field length.
 * @param {string} value
 * @param {number} max
 * @param {string} fieldName
 * @returns {string|null} error message or null
 */
function maxLength(value, max, fieldName) {
  if (typeof value === 'string' && value.length > max) {
    return `${fieldName} must be ${max} characters or less (got ${value.length})`;
  }
  return null;
}

/**
 * Validate a numeric field is a positive number.
 * @param {*} value
 * @param {string} fieldName
 * @returns {string|null} error message or null
 */
function positiveNumber(value, fieldName) {
  if (value !== undefined && value !== null) {
    const num = Number(value);
    if (isNaN(num) || num < 0) {
      return `${fieldName} must be a positive number`;
    }
  }
  return null;
}

/**
 * Validate enum value.
 * @param {*} value
 * @param {string[]} allowed
 * @param {string} fieldName
 * @returns {string|null} error message or null
 */
function enumValue(value, allowed, fieldName) {
  if (value !== undefined && !allowed.includes(value)) {
    return `${fieldName} must be one of: ${allowed.join(', ')}`;
  }
  return null;
}

/**
 * Middleware factory: validates req.body fields against rules.
 * @param {Object} rules - { fieldName: { required?, max?, type? } }
 * @returns Express middleware
 */
function validateBody(rules) {
  return (req, res, next) => {
    for (const [field, rule] of Object.entries(rules)) {
      const value = req.body[field];

      if (rule.required && (value === undefined || value === null || value === '')) {
        return res.status(400).json({ error: `${field} is required` });
      }

      if (value !== undefined && value !== null && rule.max && typeof value === 'string') {
        if (value.length > rule.max) {
          return res.status(400).json({ error: `${field} must be ${rule.max} characters or less` });
        }
      }

      if (value !== undefined && value !== null && rule.type === 'number') {
        const num = Number(value);
        if (isNaN(num)) {
          return res.status(400).json({ error: `${field} must be a number` });
        }
      }

      if (value !== undefined && value !== null && rule.enum && !rule.enum.includes(value)) {
        return res.status(400).json({ error: `${field} must be one of: ${rule.enum.join(', ')}` });
      }
    }
    next();
  };
}

module.exports = {
  requireFields,
  maxLength,
  positiveNumber,
  enumValue,
  validateBody,
  MAX_USERNAME,
  MAX_PASSWORD,
  MAX_NAME,
  MAX_EMAIL,
  MAX_PHONE,
  MAX_REASON,
  MAX_MESSAGE,
  MAX_TEXT,
  MAX_URL,
};
