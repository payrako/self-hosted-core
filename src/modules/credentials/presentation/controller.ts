import { Controller, Get, Post, Body, HttpCode } from "@nestjs/common";
import { CredentialCommand } from "../../../transport/v1/credentials";
import type { Credentials } from "../application/manage";
export abstract class ConsoleCredentials {
  abstract current(): Credentials;
  abstract confirm(password: string, factor?: string): Promise<void>;
}
@Controller("v1/credentials")
export class CredentialController {
  constructor(private readonly service: ConsoleCredentials) {}
  @Get() list() {
    return this.service.current().list();
  }
  @Post()
  @HttpCode(200)
  async change(@Body() raw: unknown) {
    const admin = this.service.current();
    const { password, factor, ...change } = CredentialCommand.parse(raw);
    await this.service.confirm(password, factor);
    return admin.change(change);
  }
}
