import { randomUUID } from "node:crypto";
import type { DB } from "../../../platform/postgres";
import { assert } from "../../../shared-kernel/rules";
import type { Profiles } from "../application/profiles";

export const profiles = (db: DB): Profiles => ({
  async create(org, { name, country, currency }) {
    const id = randomUUID();
    await db.query("INSERT INTO tenants(tenant) VALUES($1)", [id]);
    const result = await db.query(
      "INSERT INTO merchant_profiles(tenant,organization,name,country,currency) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
      [id, org, name, country, currency],
    );
    assert(result.rowCount, "merchant_name_taken");
    return id;
  },
  async edit(org, id, { name, country, currency }) {
    const clash = await db.query(
      "SELECT 1 FROM merchant_profiles WHERE organization=$1 AND tenant<>$2 AND lower(name)=lower($3)",
      [org, id, name],
    );
    assert(!clash.rowCount, "merchant_name_taken");
    const result = await db.query(
      "UPDATE merchant_profiles SET name=$3,country=$4,currency=$5 WHERE organization=$1 AND tenant=$2",
      [org, id, name, country, currency],
    );
    assert(result.rowCount, "not_found");
  },
  async pause(org, id, paused) {
    const result = await db.query(
      "UPDATE merchant_profiles SET paused=$3 WHERE organization=$1 AND tenant=$2",
      [org, id, paused],
    );
    assert(result.rowCount, "not_found");
    await db.query("UPDATE tenants SET suspended=$2 WHERE tenant=$1", [
      id,
      paused,
    ]);
  },
  async archive(org, archived) {
    await db.query(
      "UPDATE tenants t SET suspended=($2 OR p.paused) FROM merchant_profiles p WHERE p.organization=$1 AND t.tenant=p.tenant",
      [org, archived],
    );
  },
});
