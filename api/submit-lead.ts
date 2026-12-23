import type { VercelRequest, VercelResponse } from "@vercel/node";
import crypto from "node:crypto";

// Inlined security helpers (Vercel excludes api/_*.ts and crashes on extensionless ESM imports)
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_FILL_TIME_MS = 3000;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_REQUESTS_PER_IP = 5;
const MAX_REQUESTS_PER_EMAIL = 2;

const ipBuckets = new Map<string, { count: number; resetAt: number }>();
const emailBuckets = new Map<string, { count: number; resetAt: number }>();

function consumeBucket(map: Map<string, { count: number; resetAt: number }>, key: string, max: number, now: number): boolean {
  if (map.size >= 500) {
    for (const [k, entry] of map.entries()) {
      if (entry.resetAt <= now) map.delete(k);
    }
  }
  const existing = map.get(key);
  if (!existing || existing.resetAt <= now) {
    map.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (existing.count >= max) return false;
  existing.count += 1;
  return true;
}

function getClientIp(req: VercelRequest): string {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) return xff.split(",")[0].trim();
  if (Array.isArray(xff) && xff.length > 0) return xff[0].trim();
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) return realIp.trim();
  return req.socket?.remoteAddress || "unknown";
}

function checkRateLimit(ip: string, email: string): { allowed: boolean; reason?: string } {
  const now = Date.now();
  if (!consumeBucket(ipBuckets, ip || "unknown", MAX_REQUESTS_PER_IP, now)) {
    return { allowed: false, reason: "Too many submissions from this IP. Please try again later." };
  }
  const normEmail = (email || "").trim().toLowerCase();
  if (normEmail && !consumeBucket(emailBuckets, normEmail, MAX_REQUESTS_PER_EMAIL, now)) {
    return { allowed: false, reason: "Too many submissions for this email address. Please try again later." };
  }
  return { allowed: true };
}

function validatePhoneServer(phone: unknown): { valid: boolean; reason?: string } {
  if (phone === undefined || phone === null) return { valid: true };
  const raw = String(phone).trim();
  if (!raw || raw.toLowerCase() === "n/a" || raw.toLowerCase() === "undefined") return { valid: true };
  if (/[a-zA-Z]/.test(raw)) return { valid: false, reason: "Phone number must not contain letters." };
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return { valid: false, reason: "Phone number must contain between 7 and 15 digits." };
  return { valid: true };
}

function validateHoneypotAndTiming(honeypot: unknown, formLoadedAt: unknown, isPartialLead: boolean): { valid: boolean; reason?: string } {
  if (typeof honeypot === "string" && honeypot.trim().length > 0) {
    return { valid: false, reason: "Bot submission rejected." };
  }
  if (!isPartialLead && formLoadedAt !== undefined && formLoadedAt !== null && formLoadedAt !== "") {
    const loadedMs = Number(formLoadedAt);
    if (!Number.isFinite(loadedMs) || loadedMs <= 0) return { valid: false, reason: "Invalid form timing metadata." };
    if (Date.now() - loadedMs < MIN_FILL_TIME_MS) return { valid: false, reason: "Form submitted too quickly. Please try again." };
  }
  return { valid: true };
}

async function verifyCaptchaServer({ turnstileToken, recaptchaToken, clientIp }: { turnstileToken?: string; recaptchaToken?: string; clientIp?: string }): Promise<{ valid: boolean; reason?: string }> {
  const turnstileSecret = process.env.TURNSTILE_SECRET_KEY || "";
  const recaptchaSecret = process.env.RECAPTCHA_SECRET_KEY || "";

  if (turnstileSecret && (turnstileToken?.trim() || !recaptchaSecret || !recaptchaToken?.trim())) {
    if (!turnstileToken || !turnstileToken.trim()) return { valid: false, reason: "Security verification (Turnstile) is required." };
    const body = new URLSearchParams({ secret: turnstileSecret, response: turnstileToken.trim() });
    if (clientIp && clientIp !== "unknown") body.set("remoteip", clientIp);
    const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const data = (await resp.json().catch(() => ({}))) as { success?: boolean };
    if (!data.success) return { valid: false, reason: "Cloudflare Turnstile verification failed." };
    return { valid: true };
  }

  if (recaptchaSecret) {
    if (!recaptchaToken || !recaptchaToken.trim()) return { valid: false, reason: "Security verification (reCAPTCHA) is required." };
    const body = new URLSearchParams({ secret: recaptchaSecret, response: recaptchaToken.trim() });
    if (clientIp && clientIp !== "unknown") body.set("remoteip", clientIp);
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

function getInternalAuthToken(): string {
  const seed = process.env.RECAPTCHA_SECRET_KEY || process.env.TURNSTILE_SECRET_KEY || process.env.BREVO_API_KEY || "converse-internal";
  return crypto.createHash("sha256").update(`${seed}:submit-lead`).digest("hex");
}

async function dispatchBrevoOverHttp(req: VercelRequest, payload: Record<string, unknown>) {
  const host = req.headers.host;
  if (!host) return;
  const proto = (req.headers["x-forwarded-proto"] as string) || "https";
  await fetch(`${proto}://${host}/api/send-brevo-email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-internal-lead-auth": getInternalAuthToken(),
    },
    body: JSON.stringify(payload),
  });
}

const GOOGLE_APPS_SCRIPT_URL =
  process.env.GOOGLE_APPS_SCRIPT_URL ||
  "https://script.google.com/macros/s/AKfycbyuCXLpkK2e8kC37As23AnW4aw-s0cs0irjmtEXHP9mN5QPMDjqNmnWbgYBcZWMKT4x/exec";

const ZOHO_ACTION_URL =
  process.env.ZOHO_ACTION_URL || "https://crm.zoho.in/crm/WebToLeadForm";
const ZOHO_XNQSJSDP =
  process.env.ZOHO_XNQSJSDP ||
  "1c33e6d3fbff97e90413e4a3614014bdb5b3d16d75adcc2d7e205170aeabe170";
const ZOHO_XMIWTLD =
  process.env.ZOHO_XMIWTLD ||
  "c16e5252465e45feb11c2b1beddf667bc1c44015c408a9c1ebf73abfa0ecd72a1d322d2cb5ddb72208ff2076a36af73e";

interface SubmitLeadBody {
  fullName?: string;
  email?: string;
  phone?: string;
  countryName?: string;
  product?: string;
  subject?: string;
  message?: string;
  form_source?: string;
  page_url?: string;
  device_info?: string;
  captcha_token?: string;
  turnstile_token?: string;
  honeypot?: string;
  form_loaded_at?: number;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  utm_id?: string;
  extraFields?: Record<string, string>;
}

async function submitToGoogleSheet(body: SubmitLeadBody, cleanPhone: string) {
  const finalPayload: Record<string, string> = {
    fullName: body.fullName || "",
    email: body.email || "",
    phone: cleanPhone,
    countryName: body.countryName || "N/A",
    product: body.product || "N/A",
    subject: body.subject || body.form_source || "Website Enquiry",
    message: body.message || "N/A",
    form_source: body.form_source || "Website",
    captcha_token: body.captcha_token || body.turnstile_token || "",
    utm_source: body.utm_source || "Direct",
    utm_medium: body.utm_medium || "N/A",
    utm_campaign: body.utm_campaign || "N/A",
    utm_term: body.utm_term || "N/A",
    utm_content: body.utm_content || "N/A",
    utm_id: body.utm_id || "N/A",
    page_url: body.page_url || "",
    device_info: body.device_info || "",
  };

  if (body.extraFields) {
    Object.entries(body.extraFields).forEach(([key, value]) => {
      finalPayload[key] = value ?? "";
    });
  }

  const params = new URLSearchParams();
  Object.entries(finalPayload).forEach(([key, value]) => {
    params.append(key, value);
  });

  await fetch(GOOGLE_APPS_SCRIPT_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
}

async function submitToZohoCRM(body: SubmitLeadBody) {
  const rawName = (body.fullName || "").trim();
  const ignoreName = !rawName || rawName === "N/A" || rawName.toLowerCase() === "undefined";
  let firstName = "";
  let lastName = "";

  if (!ignoreName) {
    const parts = rawName.split(/\s+/);
    if (parts.length > 1) {
      firstName = parts.slice(0, -1).join(" ");
      lastName = parts[parts.length - 1];
    } else {
      lastName = parts[0];
    }
  }

  if (!lastName) {
    lastName = "Website Lead";
  }

  const company =
    body.extraFields?.companyName ||
    body.extraFields?.company ||
    body.product ||
    "Website Inquiry";

  const descriptionLines: string[] = [
    `Form Source: ${body.form_source || "Website"}`,
    `Subject: ${body.subject || body.form_source || "Website Enquiry"}`,
    `Page URL: ${body.page_url || "N/A"}`,
    `Product/Add-on: ${body.product || "N/A"}`,
    `Country: ${body.countryName || "N/A"}`,
    `UTM Source: ${body.utm_source || "Direct"} | Medium: ${body.utm_medium || "N/A"} | Campaign: ${body.utm_campaign || "N/A"}`,
    `UTM Term: ${body.utm_term || "N/A"} | Content: ${body.utm_content || "N/A"} | ID: ${body.utm_id || "N/A"}`,
  ];

  if (body.message && body.message !== "N/A") {
    descriptionLines.push(`Message: ${body.message}`);
  }

  if (body.extraFields) {
    const extraFiltered = Object.entries(body.extraFields).filter(
      ([k]) => !["companyName", "company", "partial_lead", "send_user_email", "pdf_base64"].includes(k)
    );
    if (extraFiltered.length > 0) {
      descriptionLines.push("--- Additional Details ---");
      extraFiltered.forEach(([k, v]) => {
        descriptionLines.push(`${k}: ${v}`);
      });
    }
  }

  const zohoParams = new URLSearchParams();
  zohoParams.append("xnQsjsdp", ZOHO_XNQSJSDP);
  zohoParams.append("xmIwtLD", ZOHO_XMIWTLD);
  zohoParams.append("actionType", "TGVhZHM=");
  zohoParams.append("returnURL", "https://theconverseai.com/");
  zohoParams.append("First Name", firstName);
  zohoParams.append("Last Name", lastName);
  zohoParams.append("Company", company);
  zohoParams.append("Email", body.email || "");
  zohoParams.append("Phone", body.phone || "");
  zohoParams.append("Lead Source", body.form_source || "Website");
  zohoParams.append("URL", body.page_url || "");
  zohoParams.append("Description", descriptionLines.join("\n"));

  await fetch(ZOHO_ACTION_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: zohoParams.toString(),
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  try {
    const body = (req.body || {}) as SubmitLeadBody;
    const email = (body.email || "").trim();

    if (!email || !EMAIL_REGEX.test(email)) {
      return res.status(400).json({ error: "Valid email is required." });
    }

    const isPartialLead =
      body.extraFields?.partial_lead === "true" ||
      body.extraFields?.send_user_email === "false";

    const honeypotCheck = validateHoneypotAndTiming(
      body.honeypot,
      body.form_loaded_at,
      isPartialLead
    );
    if (!honeypotCheck.valid) {
      return res.status(400).json({ error: honeypotCheck.reason });
    }

    const phoneCheck = validatePhoneServer(body.phone);
    if (!phoneCheck.valid) {
      return res.status(400).json({ error: phoneCheck.reason });
    }

    const clientIp = getClientIp(req);
    const rateCheck = checkRateLimit(clientIp, email);
    if (!rateCheck.allowed) {
      return res.status(429).json({ error: rateCheck.reason });
    }

    if (!isPartialLead) {
      const captchaCheck = await verifyCaptchaServer({
        turnstileToken: body.turnstile_token,
        recaptchaToken: body.captcha_token,
        clientIp,
      });
      if (!captchaCheck.valid) {
        return res.status(403).json({ error: captchaCheck.reason });
      }
    }

    const cleanPhone = body.phone ? body.phone.replace(/^\+/, "").trim() : "";

    await Promise.allSettled([
      submitToGoogleSheet({ ...body, email }, cleanPhone),
      submitToZohoCRM({ ...body, email }),
      dispatchBrevoOverHttp(req, {
        email,
        fullName: body.fullName,
        phone: body.phone,
        countryName: body.countryName,
        product: body.product,
        subject: body.subject || body.form_source || "Website Enquiry",
        message: body.message,
        form_source: body.form_source,
        page_url: body.page_url,
        extraFields: {
          ...body.extraFields,
          utm_source: body.utm_source || "Direct",
          utm_medium: body.utm_medium || "N/A",
          utm_campaign: body.utm_campaign || "N/A",
          utm_term: body.utm_term || "N/A",
          utm_content: body.utm_content || "N/A",
          utm_id: body.utm_id || "N/A",
        },
      }),
    ]);

    return res.status(200).json({ success: true });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error("Server error submitting lead:", errorMsg);
    return res.status(500).json({ error: "Internal server error" });
  }
}
