import type { MqttPublish } from "./adapters/types";
import type { Env } from "./env";

/**
 * Publisering via EMQX REST-API (POST {base}/publish, Basic-auth med App ID/Secret).
 * Samme endepunkt finnes i EMQX Cloud Serverless og i åpen kildekode-EMQX 5 (/api/v5/publish).
 * 200 = levert til abonnenter, 202 "no_matching_subscribers" = OK (retained lagres likevel).
 */
export async function publish(env: Env, msgs: MqttPublish[]): Promise<void> {
  if (!msgs.length) return;
  if (!env.EMQX_API_URL) throw new Error("EMQX_API_URL er ikke satt");
  const auth = btoa(`${env.EMQX_APP_ID ?? ""}:${env.EMQX_APP_SECRET ?? ""}`);
  const body = msgs.map((m) => ({ topic: m.topic, payload: m.payload, qos: m.qos, retain: m.retain }));
  const res = await fetch(`${env.EMQX_API_URL.replace(/\/$/, "")}/publish/bulk`, {
    method: "POST",
    headers: { authorization: `Basic ${auth}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status !== 200 && res.status !== 202) {
    throw new Error(`EMQX publish feilet: ${res.status} ${(await res.text()).slice(0, 200)}`);
  }
}
