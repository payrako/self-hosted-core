import {
  selection,
  switchEnvironment,
  type Choice,
  type Availability,
  type Selection,
} from "../domain/environment";

export type EnvironmentRequest = Choice & { merchant: string; session: string };
type View = {
  stored?: Choice;
  production: Availability;
  save(next: Choice): Promise<void>;
};
type Run = (
  who: { person: string; digest: string },
  request: EnvironmentRequest,
  apply: (view: View) => Promise<Selection>,
) => Promise<Selection>;

// Selecting a workspace must never provision a provider, admit a merchant or dispatch work.
export class Environments {
  constructor(private readonly run: Run) {}
  change(who: { person: string; digest: string }, request: EnvironmentRequest) {
    return this.run(who, request, async ({ stored, production, save }) => {
      const current = selection(stored, production);
      const next = switchEnvironment(current, request);
      if (next !== current) await save(next);
      return next;
    });
  }
}
