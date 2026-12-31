import { assert } from "../../../shared-kernel/rules";
import {
  checkSecret,
  transition,
  failure,
  type Change,
} from "../domain/source";
import type { Options } from "./ports";

export class StatementSync {
  constructor(private readonly options: Options) {}
  history(tenant: string, page: number) {
    return this.options.manage(tenant, (catalog) => catalog.list(page));
  }
  change(tenant: string, change: Change) {
    return this.options.manage(tenant, async (catalog) => {
      if (change.action === "create") {
        const { setup } = change;
        checkSecret(setup.driver, setup.secret);
        return catalog.create(setup, this.options.configure(setup));
      }
      const source = await catalog.get(change.id);
      return catalog.change(source, change, transition(source, change));
    });
  }
  async poll() {
    const job = await this.options.claim();
    if (!job) return false;
    try {
      const keys = await this.options.keys(job);
      // HTTP, pagination and decoding are deliberately outside a transaction.
      const page = await this.options.read(job, keys);
      assert(
        Number.isSafeInteger(page.next) && page.next >= job.source.position,
        "sync_sequence",
      );
      await this.options.commit(job, page);
    } catch (error) {
      const { code, delay } = failure(error, job.source.failures + 1);
      await this.options.fail(job, code, delay);
    }
    return true;
  }
}
