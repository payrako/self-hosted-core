import { Body, Controller, HttpCode, Post } from "@nestjs/common";
import { Managers } from "../../../transport/http/managers";
import {
  SourceCommand,
  SourceReply,
} from "../../../transport/v1/statement-sync";
import { StatementSync } from "../public-api";

@Controller()
export class SourceController {
  constructor(
    private readonly sync: StatementSync,
    private readonly managers: Managers,
  ) {}
  @Post("v1/live/settlements/sources")
  @HttpCode(200)
  async command(@Body() input: unknown) {
    const { tenant, person } = this.managers.current();
    const command = SourceCommand.parse(input);
    if (command.action === "history")
      return SourceReply.parse(await this.sync.history(tenant, command.page));
    await this.managers.limit(person);
    await this.managers.confirm(command.password, command.factor);
    await this.sync.change(tenant, command);
    return { kind: "ok" };
  }
}
