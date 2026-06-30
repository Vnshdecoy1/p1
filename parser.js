/**
 * parser.js — Strict Phone Parsing Logic
 *
 * Parses lines from uploaded .txt files and extracts:
 *   • Phone number (primary target — always prioritized)
 *   • Email address (if present)
 *   • Name (if present)
 *
 * Handles noisy, corrupted, and arbitrarily formatted input.
 * Fallback: phone is always captured if ≥7 digits exist;
 *           name/email default to "-" when unparseable.
 */

'use strict';

/**
 * Extract a phone number from raw text by stripping all non-digit chars.
 * Returns the digit string if ≥7 digits found, otherwise "-".
 */
function extractPhoneRegex(text) {
  const digits = text.replace(/[^\d]/g, '');
  if (digits.length >= 7) {
    return digits;
  }
  return '-';
}

/**
 * Parse a single line of input and return { phone, email, name }.
 *
 * Strategy:
 *  1. Extract email first (standard regex), then remove it from line.
 *  2. Split remaining text by delimiters (comma, semicolon, tab, pipe).
 *  3. If multiple fields: pick the one with the most digits as phone,
 *     remaining alphabetical fields become the name.
 *  4. If single field: strip all non-digits for phone,
 *     strip all non-letters for name.
 *  5. Fallback: mark unrecoverable fields as "-".
 */
function parseLine(line) {
  // 1. Extract email
  const emailRegex = /[\w.-]+@[\w.-]+\.[a-zA-Z]{2,}/g;
  const emails = line.match(emailRegex);
  let email = '-';
  let lineWithoutEmail = line;

  if (emails && emails.length > 0) {
    email = emails[0];
    lineWithoutEmail = line.replace(email, '');
  }

  // 2. Split by common separators
  const parts = lineWithoutEmail.split(/[,;\t|]+/);
  let phone = '-';
  let name = '-';

  if (parts.length >= 2) {
    // Multiple fields — locate the best phone candidate
    let bestPhonePart = '';
    let maxDigits = 0;
    const nameParts = [];

    parts.forEach(part => {
      const cleanPart = part.trim();
      if (!cleanPart) return;
      const digitsCount = (cleanPart.match(/\d/g) || []).length;

      if (digitsCount > maxDigits && digitsCount >= 7) {
        // If we previously had a phone candidate, push it to name parts
        if (bestPhonePart) {
          const prevAlpha = bestPhonePart.replace(/[^a-zA-Z]/g, '');
          if (prevAlpha.length > 0) nameParts.push(bestPhonePart);
        }
        maxDigits = digitsCount;
        bestPhonePart = cleanPart;
      } else {
        // Collect non-phone parts as potential name segments
        if (cleanPart.replace(/[^a-zA-Z]/g, '').length > 0) {
          nameParts.push(cleanPart);
        }
      }
    });

    if (bestPhonePart) {
      phone = bestPhonePart.replace(/[^\d]/g, '');
      name = nameParts.join(' ').trim() || '-';
    } else {
      phone = extractPhoneRegex(lineWithoutEmail);
      name = parts.join(' ').trim() || '-';
    }
  } else {
    // Single field — extract phone and name from the same text
    phone = extractPhoneRegex(lineWithoutEmail);

    let cleanedLine = lineWithoutEmail;
    if (phone !== '-') {
      cleanedLine = lineWithoutEmail.replace(/[\d\s()+\-xX]{7,}/, '');
    }
    const possibleName = cleanedLine
      .replace(/[^a-zA-Z\s]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    name = possibleName || '-';
  }

  return { phone, email, name };
}

/**
 * Parse an entire file's content (string) into an array of lead objects.
 * Skips blank lines and lines where no valid phone could be extracted.
 */
function parseFileContent(content) {
  const lines = content.split(/\r?\n/);
  const leads = [];

  lines.forEach(line => {
    if (line.trim().length === 0) return;
    const parsed = parseLine(line);
    if (parsed.phone !== '-') {
      leads.push({
        phone: parsed.phone,
        email: parsed.email,
        name: parsed.name,
        status: 'pending',
        dialedAt: null,
        pressed1: false,
      });
    }
  });

  return leads;
}

module.exports = { parseLine, extractPhoneRegex, parseFileContent };
