import { pool } from "../../../platform/postgres";
import type { Processor, EvidenceReader } from "../application/ports";

function scenario(request: unknown) {
  return request && typeof request === "object" && "scenario" in request
    ? request.scenario
    : undefined;
}
export const simulator: Processor = {
  supports(_provider, request, index) {
    return !(scenario(request) === "unavailable" && index === 0);
  },
  async send({ tenant, operation, id, provider, amount, currency, request }) {
    const outcome = scenario(request);
    if (outcome === "decline") return { status: "declined" };
    // An independent commit models a processor effect that survives worker loss.
    await pool.query(
      "INSERT INTO simulator_effects(id,tenant,operation,provider,amount,currency) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING",
      [id, tenant, operation, provider, amount, currency],
    );
    return outcome === "timeout"
      ? { status: "unknown" }
      : { status: "confirmed", reference: id };
  },
};
export const readEffect: EvidenceReader = async ({ tenant, operation }) => {
  const {
    rows: [row],
  } = await pool.query(
    "SELECT tenant,id,operation,provider,amount,currency FROM simulator_effects WHERE tenant=$1 AND operation=$2",
    [tenant, operation],
  );
  if (!row) return undefined;
  return {
    ...row,
    amount: Number(row.amount),
    status: "confirmed",
    reference: row.id,
  };
};
