import { actorContext, machineContext } from "../../../platform/actor";
import type { DB } from "../../../platform/postgres";
import type { Audit } from "../public-api";
export const auditLog =
  (db: DB): Audit =>
  async (tenant, actor, action, subject) => {
    await db.query(
      "INSERT INTO audit(tenant,actor,action,subject) VALUES ($1,$2,$3,$4)",
      [
        tenant,
        actorContext.getStore()?.person ??
          machineContext.getStore()?.keyId ??
          actor,
        action,
        subject,
      ],
    );
  };
