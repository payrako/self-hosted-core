import { transaction } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Sealer } from "../application/ports";
import { envelope } from "./postgres";

// Resolve immediately before a trusted adapter call. No SQL transaction spans network I/O.
export const resolveWith =
  (vault: Sealer) => async (tenant: string, provider: string) => {
    if (tenant === "demo" || tenant === "second") return;
    return transaction(async (db) => {
      const record = await envelope(db, tenant, provider);
      if (!record) return;
      assert(!record.revoked, "credential_revoked");
      const material = vault.open(
        { tenant, provider, version: record.version },
        record,
      );
      const used = await db.query(
        "UPDATE provider_secrets SET used_at=clock_timestamp() WHERE tenant=$1 AND provider=$2 AND environment='sandbox' AND version=$3 AND revoked_at IS NULL",
        [tenant, provider, record.version],
      );
      assert(used.rowCount, "credential_revoked");
      return material;
    });
  };
