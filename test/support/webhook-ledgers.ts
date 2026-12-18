import type pg from "pg";
import type { Clock } from "../../src/domain/deadline.ts";
import {
  createPostgresDeliveryLog,
  createPostgresReplayLedger,
} from "../../src/store/webhook-ledger.ts";

/** The durable ledgers production wires, so bridge tests run against the same Postgres tables. */
export function webhookLedgers(world: { readonly pool: pg.Pool; readonly clock: Clock }) {
  return {
    deliveries: createPostgresDeliveryLog(world),
    replays: createPostgresReplayLedger(world),
  };
}
