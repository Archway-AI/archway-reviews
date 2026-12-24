/**
 * Twilio webhook events for one tenant: an inbound STOP suppresses the keyed phone hash at once,
 * and a status callback records delivery. Never logs or stores the phone or the message body.
 */
import type pg from "pg";
import { normalizePhoneE164, parseSmsKeyword, phoneHmac, type E164Phone } from "../domain/sms.ts";
import { withTenantTransaction } from "../store/db.ts";
import { recordSmsDeliveryStatus, upsertSmsSuppression } from "../store/sms.ts";
import { lockTenantLifecycle } from "../store/tenants.ts";

/** Twilio error 21610: the recipient replied STOP to this sender. */
const TWILIO_UNSUBSCRIBED_RECIPIENT = "21610";
const MESSAGE_SID = /^[A-Za-z0-9]{2,64}$/;
const MESSAGE_STATUS = /^[a-z_]{1,32}$/;

export interface TwilioSmsEvent {
  /** The merchant's Twilio number: `To` of an inbound message, `From` of a status callback. */
  readonly merchantNumber: E164Phone | null;
  /** Set for an inbound message that opts out (STOP keyword or `OptOutType=STOP`). */
  readonly optOutFrom: string | null;
  /** Set for a status callback. */
  readonly status: {
    readonly messageSid: string;
    readonly messageStatus: string;
    readonly unsubscribed: boolean;
  } | null;
}

export function parseTwilioSmsEvent(params: Readonly<Record<string, string>>): TwilioSmsEvent {
  const inbound = params.Body !== undefined || params.OptOutType !== undefined;
  const optsOut =
    inbound &&
    (params.OptOutType?.toUpperCase() === "STOP" ||
      parseSmsKeyword(params.Body ?? "") === "opt_out");
  const sid = params.MessageSid ?? params.SmsSid;
  const messageStatus = params.MessageStatus?.toLowerCase();
  return {
    merchantNumber: normalizePhoneE164((inbound ? params.To : params.From) ?? ""),
    optOutFrom: optsOut ? (params.From ?? null) : null,
    status:
      !inbound &&
      sid &&
      messageStatus &&
      MESSAGE_SID.test(sid) &&
      MESSAGE_STATUS.test(messageStatus)
        ? {
            messageSid: sid,
            messageStatus,
            unsubscribed: params.ErrorCode === TWILIO_UNSUBSCRIBED_RECIPIENT,
          }
        : null,
  };
}

/** False when the tenant is no longer active: nothing was written. */
export async function applyTwilioSmsEvent(
  pool: pg.Pool,
  input: {
    readonly tenantId: string;
    readonly senderHmacSecret: string;
    readonly event: TwilioSmsEvent;
    readonly now: Date;
  },
): Promise<boolean> {
  const { tenantId, event, now } = input;
  const from = event.optOutFrom ? normalizePhoneE164(event.optOutFrom) : null;
  if (!from && !event.status) return true;
  return withTenantTransaction(pool, tenantId, async (db) => {
    // An uninstalled or redacting tenant gets no new rows, which its redaction would miss.
    if ((await lockTenantLifecycle(db, tenantId)) !== "active") return false;
    if (from) {
      await upsertSmsSuppression(db, {
        tenantId,
        phoneHmac: phoneHmac(input.senderHmacSecret, tenantId, from),
        reason: "stop",
        source: "twilio_inbound",
        at: now,
      });
    }
    if (event.status) {
      const sentTo = await recordSmsDeliveryStatus(db, {
        tenantId,
        providerMessageId: event.status.messageSid,
        deliveryStatus: event.status.messageStatus,
        at: now,
      });
      if (sentTo && event.status.unsubscribed) {
        await upsertSmsSuppression(db, {
          tenantId,
          phoneHmac: sentTo,
          reason: "carrier_opt_out",
          source: "twilio_status",
          at: now,
        });
      }
    }
    return true;
  });
}
