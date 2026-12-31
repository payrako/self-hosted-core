import { assert } from "../../../shared-kernel/rules";
import type { UnitOfWork } from "../../../shared-kernel/unit-of-work";
import type {
  Challenge,
  Person,
  Purpose,
  SignIn,
  SignedIn,
  SecurityCommand,
} from "../domain/person";
import type { Access, Identities, Secrets } from "./ports";

export class Identity {
  constructor(
    private readonly run: UnitOfWork<Access>,
    private readonly keys: Secrets,
    private readonly challengeHash: (value: string) => string,
  ) {}
  private code(email: string, purpose: Purpose, value: string) {
    return this.challengeHash([purpose, email, value].join(":"));
  }
  async request(email: string, purpose: Purpose) {
    const code = this.keys.challenge();
    await this.run(async ({ identities: store }) => {
      const exists = !!(await store.find(email));
      if (exists === (purpose === "reset"))
        await store.challenge(
          email,
          purpose,
          this.code(email, purpose, code),
          code,
        );
    });
    return { ok: true };
  }
  private async session(store: Identities, id: string) {
    const token = this.keys.token();
    await store.start(id, this.keys.digest(token));
    await store.log(id, "login");
    return { token };
  }
  async register(input: Challenge & { name: string; password: string }) {
    const { email, password, name, code } = input;
    const hash = await this.keys.password(password);
    return this.run(async ({ identities: store }) => {
      await store.consume(
        email,
        "register",
        this.code(email, "register", code),
      );
      const person = await store.create(email, name, hash);
      await store.log(person.id, "register");
      return this.session(store, person.id);
    });
  }
  private async verify(store: Identities, person: Person, factor?: string) {
    if (!person.factor) return;
    assert(factor, "factor_required");
    const digest = this.keys.digest(factor);
    if (person.recovery.includes(digest)) {
      await store.used(person.id, { recovery: digest });
      await store.log(person.id, "recovery");
      return;
    }
    const secret = this.keys.open(person.factor, "factor:" + person.id);
    const step = this.keys.step(secret, factor);
    assert(
      step !== undefined && step > Number(person.last_step),
      "invalid_factor",
    );
    await store.used(person.id, { step });
  }
  async login({ email, password, factor }: SignIn) {
    const person = await this.run(({ identities }) => identities.find(email));
    const ok = await this.keys.matches(password, person?.password_hash);
    assert(person && ok, "invalid_credentials");
    return this.run(async ({ identities: store }) => {
      const current = await store.find(email, true);
      assert(
        current && current.password_hash === person.password_hash,
        "invalid_credentials",
      );
      await this.verify(store, current, factor);
      return this.session(store, current.id);
    });
  }
  async reset({ email, code, password, factor }: SignIn & Challenge) {
    const hash = await this.keys.password(password);
    return this.run(async ({ identities: store }) => {
      const current = await store.find(email, true);
      await store.consume(email, "reset", this.code(email, "reset", code));
      assert(current, "invalid_code");
      await this.verify(store, current, factor);
      await this.replacePassword(store, current.id, hash);
      return { ok: true };
    });
  }
  private async replacePassword(store: Identities, id: string, hash: string) {
    await store.password(id, hash);
    await store.revoke(id);
    await store.log(id, "password");
  }
  async authenticate(digest: string) {
    return this.run(({ identities }) => identities.identify(digest));
  }
  async proof(who: SignedIn, password: string) {
    const person = await this.run(({ identities }) =>
      identities.find(who.email),
    );
    assert(
      person &&
        person.id === who.person &&
        (await this.keys.matches(password, person.password_hash)),
      "invalid_credentials",
    );
  }
  async stepUp(digest: string, password: string, factor?: string) {
    const who = await this.authenticate(digest);
    await this.proof(who, password);
    if (who.mfa)
      await this.run(async ({ identities: store }) => {
        const current = await store.find(who.email, true);
        assert(current && current.id === who.person, "unauthorized");
        await store.identify(digest, true);
        await this.verify(store, current, factor);
      });
  }
  async secure(digest: string, command: SecurityCommand) {
    const who = await this.authenticate(digest);
    if ("password" in command) await this.proof(who, command.password);
    const hash =
      command.action === "password"
        ? await this.keys.password(command.next)
        : null;
    return this.run(async ({ identities: store }) => {
      // Lock the person before the session for every credential change.
      const person = await store.find(who.email, true);
      assert(person && person.id === who.person, "unauthorized");
      const { session } = await store.identify(digest, true);
      const id = person.id;
      if (command.action === "password" && hash) {
        await this.verify(store, person, command.factor);
        await this.replacePassword(store, id, hash);
        return this.session(store, id);
      }
      await store.log(id, command.action);
      switch (command.action) {
        case "profile":
          await store.rename(id, command.name);
          break;
        case "revoke":
          await store.revoke(id, command.session);
          break;
        case "revokeOthers":
          await store.revoke(id, undefined, session);
          break;
        case "enroll": {
          assert(!person.factor, "already_enabled");
          const setup = this.keys.enroll(person.email);
          await store.pending(
            session,
            this.keys.seal(setup.secret, "pending:" + session),
          );
          return setup;
        }
        case "enable": {
          assert(!person.factor, "already_enabled");
          const secret = this.keys.open(
            await store.enrollment(session),
            "pending:" + session,
          );
          const step = this.keys.step(secret, command.code);
          assert(step !== undefined, "invalid_factor");
          const recovery = this.keys.codes();
          await store.factor(
            id,
            this.keys.seal(secret, "factor:" + id),
            step,
            recovery.map((value) => this.keys.digest(value)),
          );
          await store.revoke(id);
          return { ...(await this.session(store, id)), recovery };
        }
        case "renewCodes": {
          assert(person.factor, "invalid_factor");
          await this.verify(store, person, command.factor);
          const recovery = this.keys.codes();
          await store.replaceCodes(
            id,
            recovery.map((value) => this.keys.digest(value)),
          );
          await store.revoke(id);
          return { ...(await this.session(store, id)), recovery };
        }
        case "disable":
          assert(person.factor, "invalid_factor");
          await this.verify(store, person, command.factor);
          await store.factor(id, null, null, []);
          await store.revoke(id);
          return this.session(store, id);
      }
      return { ok: true };
    });
  }
  async logout(digest: string) {
    return this.run(async ({ identities: store }) => {
      const who = await store.identify(digest, true);
      await store.revoke(who.person, who.session);
      await store.log(who.person, "logout");
      return { ok: true };
    });
  }
}
