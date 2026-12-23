import { getCaptchaToken } from "./recaptcha";
import { MIN_FILL_TIME_MS, validatePhoneInput } from "./formSecurity";
import { isTurnstileEnabled } from "@/components/TurnstileWidget";

interface ContactPayload {
  fullName: string;
  email: string;
  phone: string;
  countryName?: string;
  product: string;
  subject: string;
  message: string;
  form_source: string;
  /** Anti-bot honeypot field (must remain empty). */
  honeypot?: string;
  /** Epoch ms when the form was mounted (used for minimum fill time check). */
  form_loaded_at?: number;
  /** Cloudflare Turnstile token when Turnstile is enabled. */
  turnstile_token?: string;
  /** Optional extra fields appended to the payload (e.g. PDF attachment for the audit report). */
  extraFields?: Record<string, string>;
}

const getDefaultSubject = (payload: ContactPayload) => {
  const submittedSubject = payload.subject?.trim();
  if (submittedSubject) return submittedSubject;
  if (payload.form_source?.trim()) return payload.form_source.trim();
  return "Website Enquiry";
};

export const submitContactForm = async (payload: ContactPayload): Promise<void> => {
  const isPartialLead =
    payload.extraFields?.partial_lead === "true" ||
    payload.extraFields?.send_user_email === "false";

  if (payload.honeypot && payload.honeypot.trim().length > 0) {
    throw new Error("Submission rejected.");
  }

  if (!isPartialLead && payload.form_loaded_at) {
    if (Date.now() - payload.form_loaded_at < MIN_FILL_TIME_MS) {
      throw new Error("Please take a moment before submitting the form.");
    }
  }

  if (!isPartialLead && payload.phone) {
    const phoneCheck = validatePhoneInput(payload.phone);
    if (!phoneCheck.valid) {
      throw new Error(phoneCheck.error || "Invalid phone number.");
    }
  }

  let captchaToken = "";
  if (!isPartialLead) {
    if (isTurnstileEnabled() && payload.turnstile_token !== undefined) {
      if (!payload.turnstile_token.trim()) {
        throw new Error("Please complete the security verification.");
      }
    } else {
      const token = await getCaptchaToken("contact_form");
      if (!token) {
        throw new Error("Security verification failed to load. Please refresh and try again.");
      }
      captchaToken = token;
    }
  }

  const searchParams = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
  const utm = {
    utm_source: searchParams?.get("utm_source") || (typeof localStorage !== "undefined" ? localStorage.getItem("utm_source") : null) || "Direct",
    utm_medium: searchParams?.get("utm_medium") || (typeof localStorage !== "undefined" ? localStorage.getItem("utm_medium") : null) || "N/A",
    utm_campaign: searchParams?.get("utm_campaign") || (typeof localStorage !== "undefined" ? localStorage.getItem("utm_campaign") : null) || "N/A",
    utm_term: searchParams?.get("utm_term") || (typeof localStorage !== "undefined" ? localStorage.getItem("utm_term") : null) || "N/A",
    utm_content: searchParams?.get("utm_content") || (typeof localStorage !== "undefined" ? localStorage.getItem("utm_content") : null) || "N/A",
    utm_id: searchParams?.get("utm_id") || (typeof localStorage !== "undefined" ? localStorage.getItem("utm_id") : null) || "N/A",
  };

  if (typeof window !== "undefined" && typeof localStorage !== "undefined" && searchParams) {
    ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id"].forEach((key) => {
      const val = searchParams.get(key);
      if (val) localStorage.setItem(key, val);
    });
  }

  const subject = getDefaultSubject(payload);

  const response = await fetch("/api/submit-lead", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fullName: payload.fullName || "",
      email: payload.email || "",
      phone: payload.phone || "",
      countryName: payload.countryName || "N/A",
      product: payload.product || "N/A",
      subject,
      message: payload.message || "N/A",
      form_source: payload.form_source || "Website",
      captcha_token: captchaToken,
      turnstile_token: payload.turnstile_token || "",
      honeypot: payload.honeypot || "",
      form_loaded_at: payload.form_loaded_at,
      utm_source: utm.utm_source,
      utm_medium: utm.utm_medium,
      utm_campaign: utm.utm_campaign,
      utm_term: utm.utm_term,
      utm_content: utm.utm_content,
      utm_id: utm.utm_id,
      page_url: typeof window !== "undefined" ? window.location.href : "",
      device_info: typeof navigator !== "undefined" ? navigator.userAgent.substring(0, 200) : "",
      extraFields: payload.extraFields,
    }),
  });

  if (!response.ok) {
    const errData = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(errData.error || "Submission failed. Please try again.");
  }
};
