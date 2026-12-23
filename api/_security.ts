import type { VercelRequest } from "@vercel/node";

export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MIN_FILL_TIME_MS = 3000;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const MAX_REQUESTS_PER_IP = 5;
const MAX_REQUESTS_PER_EMAIL = 2;

interface RateEntry {
  count: number;
  resetAt: number;
}

const ipBuckets = new Map<string, RateEntry>();
const emailBuckets = new Map<string, RateEntry>();

function pruneBuckets(map: Map<string, RateEntry>, now: number) {
  if (map.size < 500) return;
  for (const [key, entry] of map.entries()) {
    if (entry.resetAt <= now) map.delete(key);
  }
}

function consumeBucket(map: Map<string, RateEntry>, key: string, max: number, now: number): boolean {
  pruneBuckets(map, now);
  const existing = map.get(key);
  if (!existing || existing.resetAt <= now) {
    map.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (existing.count >= max) {
    return false;
  }
  existing.count += 1;
  return true;
}

export function getClientIp(req: VercelRequest): string {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    return xff.split(",")[0].trim();
  }
  if (Array.isArray(xff) && xff.length > 0) {
    return xff[0].trim();
  }
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

export function checkRateLimit(ip: string, email: string): { allowed: boolean; reason?: string } {
  const now = Date.now();
  const normalizedIp = ip || "unknown";
  const normalizedEmail = (email || "").trim().toLowerCase();

  if (!consumeBucket(ipBuckets, normalizedIp, MAX_REQUESTS_PER_IP, now)) {
    return { allowed: false, reason: "Too many submissions from this IP. Please try again later." };
  }
  if (normalizedEmail && !consumeBucket(emailBuckets, normalizedEmail, MAX_REQUESTS_PER_EMAIL, now)) {
    return { allowed: false, reason: "Too many submissions for this email address. Please try again later." };
  }
  return { allowed: true };
}

/**
 * Validates optional or required phone numbers.
 * Rejects any alphabetic characters (bot gibberish) and enforces 7–15 digits when provided.
 */
export function validatePhoneServer(phone: unknown): { valid: boolean; reason?: string } {
  if (phone === undefined || phone === null) return { valid: true };
  const raw = String(phone).trim();
  if (!raw || raw.toLowerCase() === "n/a" || raw.toLowerCase() === "undefined") {
    return { valid: true };
  }
  if (/[a-zA-Z]/.test(raw)) {
    return { valid: false, reason: "Phone number must not contain letters." };
  }
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) {
    return { valid: false, reason: "Phone number must contain between 7 and 15 digits." };
  }
  return { valid: true };
}

export function validateHoneypotAndTiming(
  honeypot: unknown,
  formLoadedAt: unknown,
  isPartialLead: boolean
): { valid: boolean; reason?: string } {
  if (typeof honeypot === "string" && honeypot.trim().length > 0) {
    return { valid: false, reason: "Bot submission rejected." };
  }

  if (!isPartialLead && formLoadedAt !== undefined && formLoadedAt !== null && formLoadedAt !== "") {
    const loadedMs = Number(formLoadedAt);
    if (!Number.isFinite(loadedMs) || loadedMs <= 0) {
      return { valid: false, reason: "Invalid form timing metadata." };
    }
    const elapsed = Date.now() - loadedMs;
    if (elapsed < MIN_FILL_TIME_MS) {
      return { valid: false, reason: "Form submitted too quickly. Please try again." };
    }
  }

  return { valid: true };
}

export async function verifyCaptchaServer({
  turnstileToken,
  recaptchaToken,
  clientIp,
}: {
  turnstileToken?: string;
  recaptchaToken?: string;
  clientIp?: string;
}): Promise<{ valid: boolean; reason?: string }> {
  const turnstileSecret = process.env.TURNSTILE_SECRET_KEY || "";
  const recaptchaSecret = process.env.RECAPTCHA_SECRET_KEY || "";

  if (turnstileSecret && (turnstileToken?.trim() || !recaptchaSecret || !recaptchaToken?.trim())) {
    if (!turnstileToken || !turnstileToken.trim()) {
      return { valid: false, reason: "Security verification (Turnstile) is required." };
    }
    const body = new URLSearchParams({
      secret: turnstileSecret,
      response: turnstileToken.trim(),
    });
    if (clientIp && clientIp !== "unknown") {
      body.set("remoteip", clientIp);
    }
    const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const data = (await resp.json().catch(() => ({}))) as { success?: boolean };
    if (!data.success) {
      return { valid: false, reason: "Cloudflare Turnstile verification failed." };
    }
    return { valid: true };
  }

  if (recaptchaSecret) {
    if (!recaptchaToken || !recaptchaToken.trim()) {
      return { valid: false, reason: "Security verification (reCAPTCHA) is required." };
    }
    const body = new URLSearchParams({
      secret: recaptchaSecret,
      response: recaptchaToken.trim(),
    });
    if (clientIp && clientIp !== "unknown") {
      body.set("remoteip", clientIp);
    }
    const resp = await fetch("https://www.google.com/recaptcha/api/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const data = (await resp.json().catch(() => ({}))) as { success?: boolean; score?: number };
    if (!data.success || (typeof data.score === "number" && data.score < 0.5)) {
      return { valid: false, reason: "reCAPTCHA verification failed." };
    }
    return { valid: true };
  }

  return { valid: true };
}
