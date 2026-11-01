import { config } from "dotenv";

config({
  path: `.env.${process.env.NODE_ENV || 'production'}.local`,
  override: true  // Force override system environment variables
});

export const {
  NODE_ENV,
  ACCESS_TOKEN_SECRET,
  REFRESH_TOKEN_SECRET,
  SHORT_TOKEN_SECRET,
  OTP_TOKEN_SECRET,
  WEB_TOKEN_SECRET,
  CHECKSUM_SECRET,
  BASE_URL,
  BASE_URL1,
  ACCESS_EXPIRES_IN,
  REFRESH_EXPIRES_IN,
  SHORT_EXPIRES_IN,
  OTP_EXPIRES_IN,
  WEB_EXPIRES_IN,
  HOST,
  USER,
  PASSWORD,
  DATABASE,
  REVIEWER_EMAIL,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
  IDENTIFIER,
  RPASSWORD,
  CLOUDINARY_CLOUD_NAME,
  CLOUDINARY_API_KEY,
  CLOUDINARY_API_SECRET,
  FIREBASE_CREDENTIALS,
  SMTP_HOST,
  SMTP_PORT,
  SMTP_USER,
  SMTP_PASSWORD,
  SMTP_FROM,
  SMTP_SECURE,
  GLOBAL_EMAIL_RATE_LIMIT_PER_MINUTE,
  GLOBAL_EMAIL_RATE_LIMIT_PER_HOUR,
  CAPTCHA_SECRET_KEY,
  CAPTCHA_PROVIDER,
  GCP_LOGGING_ENABLED,
  GCP_LOG_NAME
} = process.env;

export const PORT = process.env.PORT || 3000;

// Free trial length (days) applied to every subscription plan at checkout. Set to 0 to disable.
export const STRIPE_TRIAL_DAYS = Number.parseInt(process.env.STRIPE_TRIAL_DAYS ?? '7', 10) || 0;