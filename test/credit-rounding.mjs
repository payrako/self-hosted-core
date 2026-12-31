import test from "node:test";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { allocateCredit } from "../dist/modules/billing/domain/fiscal.js";
import { totals } from "../dist/modules/billing/domain/billing.js";
test("fiscal: any partition of a line restores every minor unit of tax and net", () => {
  fc.assert(
    fc.property(
      fc.array(fc.integer({ min: 1, max: 90000 }), {
        minLength: 1,
        maxLength: 40,
      }),
      fc.integer({ min: 0, max: 10000 }),
      (parts, bps) => {
        const total = parts.reduce((a, b) => a + b, 0);
        const i = { id: "demo", status: "paid", ...totals(total, 0, bps) };
        let expectedCredited = 0,
          net = 0,
          tax = 0;
        const history = [];
        for (const amount of parts) {
          const n = allocateCredit(i, history, {
            invoiceId: i.id,
            expectedCredited,
            kind: "after_payment",
            lines: [{ line: 1, amount }],
          });
          assert.ok(n.tax >= 0 && n.net >= 0 && n.tax + n.net === amount);
          expectedCredited += n.total;
          net += n.net;
          tax += n.tax;
          history.push(n);
        }
        assert.equal(net, i.net);
        assert.equal(tax, i.tax);
      },
    ),
    { numRuns: 400 },
  );
});
