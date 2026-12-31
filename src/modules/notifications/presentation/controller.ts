import { Body, Controller, HttpCode, Post } from "@nestjs/common";
import { Managers } from "../../../transport/http/managers";
import {
  NotificationCommand,
  NotificationReply,
} from "../../../transport/v1/notifications";
import { Notifications } from "../public-api";
@Controller()
export class NotificationController {
  constructor(
    private readonly service: Notifications,
    private readonly managers: Managers,
  ) {}
  @Post("v1/live/settlements/notifications")
  @HttpCode(200)
  async execute(@Body() input: unknown) {
    const { person, tenant } = this.managers.current();
    const cmd = NotificationCommand.parse(input);
    if ("password" in cmd) {
      const { password, factor, ...action } = cmd;
      await this.managers.limit(person);
      await this.managers.confirm(password, factor);
      return NotificationReply.parse(
        await this.service.execute(tenant, action),
      );
    }
    return NotificationReply.parse(await this.service.execute(tenant, cmd));
  }
}
