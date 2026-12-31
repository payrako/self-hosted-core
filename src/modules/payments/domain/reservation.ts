import { refundShares } from "../../refunds/public-api";
import { assert } from "../../../shared-kernel/rules";
import { collected, type Child, type Operation } from "./operation";

// Both the detail projection and the locked command consult this same snapshot.
export class Capacity {
  readonly remaining: number;
  constructor(
    readonly parent: Operation,
    reserved: number,
    readonly disputed: boolean,
  ) {
    this.remaining = parent.amount - reserved;
  }
  actions() {
    if (this.remaining <= 0 || this.disputed) return [];
    const kinds: Child["kind"][] = collected(this.parent)
      ? ["refund"]
      : this.parent.state === "authorized"
        ? ["capture", "cancel"]
        : [];
    return kinds.map((kind) => ({ kind, remaining: this.remaining }));
  }
  check(child: Child) {
    const { parent, remaining } = this;
    assert(parent.currency === child.currency, "currency_mismatch");
    if (child.kind === "refund") assert(collected(parent), "not_refundable");
    else assert(parent.state === "authorized", "not_authorized");
    assert(remaining >= child.amount, "amount_exceeded");
    if (child.kind === "cancel")
      assert(remaining === child.amount, "cancel_remaining_only");
  }
  distribution(child: Child, prior: readonly (number[] | null)[]) {
    if (child.kind !== "refund") return null;
    assert(!this.disputed, "disputed");
    const { request, amount } = this.parent;
    return request.kind === "split"
      ? refundShares(amount, request.beneficiaries.length, prior, child.amount)
      : null;
  }
}
