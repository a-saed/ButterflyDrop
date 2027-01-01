export interface Env {
  DROP_SESSION: DurableObjectNamespace;
  SYNC_HUB: DurableObjectNamespace;
  ALLOWED_ORIGINS?: string;
  CLOUDFLARE_TURN_KEY_ID?: string;
  CLOUDFLARE_TURN_API_TOKEN?: string;
}
