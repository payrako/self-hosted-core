import { Body, Controller, Get, HttpCode, Post } from "@nestjs/common";
import { Managers } from "../../../transport/http/managers";
import {
  LiveKeyCommand,
  LiveKeySnapshot,
  LiveKeyReply,
} from "../../../transport/v1/merchant";
import { LiveKeys } from "../public-api";

@Controller("v1/live/keys")
export class LiveKeyController {
  constructor(
    private readonly keys: LiveKeys,
    private readonly managers: Managers,
  ) {}
  @Get() async list() {
    return LiveKeySnapshot.parse(
      JSON.parse(JSON.stringify(await this.keys.snapshot())),
    );
  }
  @Post() @HttpCode(200) async change(@Body() body: unknown) {
    const { person } = this.managers.current();
    const { password, factor, ...command } = LiveKeyCommand.parse(body);
    await this.managers.limit(person);
    await this.managers.confirm(password, factor);
    return LiveKeyReply.parse(await this.keys.change(command));
  }
}
