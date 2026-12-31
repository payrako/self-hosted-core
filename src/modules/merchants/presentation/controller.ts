import { Controller, Post, Get, Req, Body } from "@nestjs/common";
import { z } from "zod";
import type { Request } from "express";
import { user } from "../../../transport/http/request";
import { Provider } from "../../../transport/v1/schemas";
import { ConnectorRegistry } from "../../connectors/public-api";
import { Merchants } from "../application/accounts";
const Update = z.strictObject({ provider: Provider, enabled: z.boolean() });
@Controller()
export class MerchantsController {
  constructor(
    private readonly merchants: Merchants,
    private readonly registry: ConnectorRegistry,
  ) {}
  @Get("v1/accounts") async accounts(@Req() req: Request) {
    const account = await this.merchants.get(user(req, "merchant", "read"));
    const { direct } = this.registry;
    return Object.keys(direct).length ? { ...account, direct } : account;
  }
  @Post("v1/accounts") update(@Req() req: Request, @Body() body: unknown) {
    const tenant = user(req, "merchant", "configure");
    const { provider, enabled } = Update.parse(body);
    return this.merchants.update(tenant, provider, enabled);
  }
  @Get("v1/capabilities") capabilities(@Req() req: Request) {
    user(req, "merchant", "read");
    return this.registry.matrix;
  }
}
