/** Secrets are set with `wrangler secret put`. They are not Wrangler bindings, so they extend the generated Env. */
export type AppEnv = Env & {
  SIMPLEFIN_ACCESS_URL?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  ALERT_EMAIL?: string;
  EMAIL_FROM?: string;
};
