import { Body, Controller, Headers, HttpCode, Post } from "@nestjs/common";
import { EnvironmentCommand } from "../../../transport/v1/access";
import { assert } from "../../../shared-kernel/rules";
import { Environments } from "../application/environments";

export abstract class EnvironmentAccess {
  abstract authenticate(
    header: string,
    person: string,
  ): Promise<{ person: string; digest: string }>;
}
@Controller("v1/environment")
export class EnvironmentController {
  constructor(
    private readonly environments: Environments,
    private readonly access: EnvironmentAccess,
  ) {}
  @Post()
  @HttpCode(200)
  async set(
    @Headers("authorization") header: string,
    @Headers("payrako-person") person: string,
    @Body() body: unknown,
  ) {
    assert(!!person, "unauthorized");
    const input = EnvironmentCommand.parse(body);
    return this.environments.change(
      await this.access.authenticate(header, person),
      input,
    );
  }
}
