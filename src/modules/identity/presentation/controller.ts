import {
  Body,
  Controller,
  Get,
  Headers,
  Ip,
  Post,
  HttpCode,
} from "@nestjs/common";
import {
  PublicCommand,
  SecurityCommand,
  TeamCommand,
} from "../../../transport/v1/access";
import { assert } from "../../../shared-kernel/rules";
import { Identity } from "../application/identity";
import type { Directory } from "../../organizations/public-api";
import type { SignedIn } from "../domain/person";
export abstract class ConsoleAccess {
  abstract digest(token: string): string;
  abstract limit(key: string, max: number): Promise<void>;
  abstract workspace(digest: string): Promise<unknown>;
  abstract directory(digest: string): Directory;
}
@Controller("v1")
export class AccessController {
  constructor(
    private readonly identity: Identity,
    private readonly access: ConsoleAccess,
  ) {}
  private digest(header?: string) {
    assert(header && /^Bearer usr_[\w-]{43}$/.test(header), "unauthorized");
    return this.access.digest(header.slice(7));
  }
  @Post("auth")
  @HttpCode(200)
  async auth(@Body() body: unknown, @Ip() ip: string) {
    const input = PublicCommand.parse(body);
    await this.access.limit("auth:" + ip, 120);
    await this.access.limit(
      input.action + ":" + input.email,
      input.action === "request" ? 5 : 10,
    );
    switch (input.action) {
      case "request":
        return this.identity.request(input.email, input.purpose);
      case "login":
        return this.identity.login(input);
      case "register":
        return this.identity.register(input);
      case "reset":
        return this.identity.reset(input);
    }
  }
  @Get("workspace") workspace(@Headers("authorization") header: string) {
    return this.access.workspace(this.digest(header));
  }
  private async throttle(who: SignedIn) {
    await this.access.limit("security:" + who.person, 30);
  }
  @Post("security")
  @HttpCode(200)
  async secure(
    @Headers("authorization") header: string,
    @Headers("payrako-person") person: string | undefined,
    @Body() body: unknown,
  ) {
    const digest = this.digest(header);
    const command = SecurityCommand.parse(body);
    if (command.action === "logout") return this.identity.logout(digest);
    const who = await this.identity.authenticate(digest);
    assert(!person || who.person === person, "unauthorized");
    await this.throttle(who);
    return this.identity.secure(digest, command);
  }
  @Post("organizations")
  @HttpCode(200)
  async team(
    @Headers("authorization") header: string,
    @Headers("payrako-person") person: string | undefined,
    @Body() body: unknown,
  ) {
    const digest = this.digest(header);
    const who = await this.identity.authenticate(digest);
    assert(!person || who.person === person, "unauthorized");
    const command = TeamCommand.parse(body);
    await this.access.limit("team:" + who.person, 120);
    if ("password" in command) {
      await this.throttle(who);
      await this.identity.proof(who, command.password);
      const { password: _, ...change } = command;
      return this.access.directory(digest).change(change);
    }
    return this.access.directory(digest).change(command);
  }
}
