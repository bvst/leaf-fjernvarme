export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;

  VEHICLE_ADAPTER: "wican" | "ovms" | "demo";
  WICAN_DEVICE_ID: string;
  OVMS_USER: string;
  OVMS_VEHICLE: string;

  EMQX_API_URL: string;
  EMQX_APP_ID?: string;
  EMQX_APP_SECRET?: string;

  /** Delt hemmelighet i headeren X-Hook-Secret fra EMQX-regelen. */
  HOOK_SECRET?: string;
  /** Engangskode for å registrere første passkey. */
  SETUP_CODE?: string;

  VAPID_PUBLIC_KEY?: string;  // base64url, 65 byte ukomprimert P-256
  VAPID_PRIVATE_JWK?: string; // JSON Web Key (EC P-256 med d)
  VAPID_SUBJECT: string;
}
