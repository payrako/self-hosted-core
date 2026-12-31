import { Body, Controller, HttpCode, Post } from "@nestjs/common";
import { Managers } from "../../../transport/http/managers";
import { CaseCommand, CaseReply } from "../../../transport/v1/discrepancies";
import { Discrepancies } from "../public-api";

@Controller()
export class CaseController {
  constructor(
    private readonly service: Discrepancies,
    private readonly managers: Managers,
  ) {}
  @Post("v1/live/settlements/cases")
  @HttpCode(200)
  async command(@Body() input: unknown) {
    const { person, tenant } = this.managers.current();
    const command = CaseCommand.parse(input);
    if ("password" in command) {
      const { password, factor, ...decision } = command;
      await this.managers.limit(person);
      await this.managers.confirm(password, factor);
      return CaseReply.parse(await this.service.execute(tenant, decision));
    }
    if (command.action === "scan" || command.action === "seen")
      await this.managers.limit(person);
    return CaseReply.parse(await this.service.execute(tenant, command));
  }
}
