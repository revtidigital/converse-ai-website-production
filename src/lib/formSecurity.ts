import type { CSSProperties } from "react";

export const MIN_FILL_TIME_MS = 3000;

/**
 * Visually hides the honeypot field off-screen without using `display: none`,
 * since automated bots often detect and skip `display: none` inputs.
 */
export const HONEYPOT_STYLE: CSSProperties = {
  position: "absolute",
  left: "-9999px",
  width: "1px",
  height: "1px",
  opacity: 0,
  pointerEvents: "none",
};

/**
 * Validates an optional phone number on the client.
 * Rejects any alphabetic characters (bot gibberish) and requires 7–15 digits when provided.
 */
export function validatePhoneInput(phone: string): { valid: boolean; error?: string } {
  const raw = (phone || "").trim();
  if (!raw) return { valid: true };
  if (/[a-zA-Z]/.test(raw)) {
    return { valid: false, error: "Phone number cannot contain letters." };
  }
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) {
    return { valid: false, error: "Please enter a valid phone number (7–15 digits)." };
  }
  return { valid: true };
}
