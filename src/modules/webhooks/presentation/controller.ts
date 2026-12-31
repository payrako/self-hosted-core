import {
  Controller,
  Post,
  Req,
  Param,
  Body,
  type RawBodyRequest,
} from "@nestjs/common";
import type { Request } from "express";
import { user, uuid } from "../../../transport/http/request";
import { ConnectorRegistry } from "../../connectors/public-api";
import { assert } from "../../../shared-kernel/rules";
import { Outcome } from "../../../transport/v1/schemas";
import { verify } from "../../identity/public-api";
import { Outcomes } from "../../execution/public-api";
import { Notifications } from "../application/notifications";
@Controller()
export class WebhooksController {
  constructor(
    private readonly notifications: Notifications,
    private readonly outcomes: Outcomes,
    private readonly registry: ConnectorRegistry,
  ) {}
  @Post("hooks/:tenant") receive(
    @Req() req: RawBodyRequest<Request>,
    @Param("tenant") tenant: string,
    @Body() body: unknown,
  ) {
    verify(
      tenant,
      req.rawBody?.toString() ?? "",
      req.get("Payrako-Signature") ?? "",
    );
    const parsed = Outcome.parse(body);
    assert(
      this.registry.simulations.includes(parsed.provider),
      "invalid_signature",
    );
    return this.outcomes.ingest(tenant, parsed);
  }
  @Post("v1/events/:id/replay") replay(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    return this.notifications.replay(
      user(req, "merchant", "operate", "webhooks"),
      uuid(id),
    );
  }
}
